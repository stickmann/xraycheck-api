'use strict';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let data = null;
let draft = null; // несохранённый выбор узлов
let draftAuto = null;

function ago(ms) {
  if (!ms) return '—';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s} с назад`;
  if (s < 3600) return `${Math.round(s / 60)} мин назад`;
  if (s < 86400) return `${Math.round(s / 3600)} ч назад`;
  return new Date(ms).toLocaleString('ru-RU');
}

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
  return j;
}

function renderAlerts() {
  const a = [];
  if (data.subscription.error) a.push(['err', data.subscription.error + (data.subscription.fromCache ? ' Показан сохранённый список узлов.' : '')]);
  if (data.warning) a.push(['warn', data.warning]);
  for (const c of data.checkers) if (!c.ok) a.push(['err', `Чекер «${c.label}» не отвечает: ${c.error}`]);
  $('#alerts').innerHTML = a.map(([t, m]) => `<div class="alert ${t}">${esc(m)}</div>`).join('');
}

function cell(r) {
  if (!r) return '<span class="st wait"><span class="dot"></span>нет данных</span>';
  if (!r.lastCheck) return '<span class="st wait"><span class="dot"></span>ожидает проверки</span>';
  return r.online
    ? `<span class="st ok"><span class="dot"></span>${r.latencyMs} мс</span>`
    : '<span class="st bad"><span class="dot"></span>недоступен</span>';
}

function renderStatus() {
  const checkers = data.checkers;
  const nodes = data.nodes.filter((n) => n.selected);

  $('#summary').innerHTML = checkers.map((c) => {
    const vals = nodes.map((n) => n.results[c.id]).filter((r) => r && r.lastCheck);
    const up = vals.filter((r) => r.online).length;
    const down = vals.length - up;
    const sub = c.ok ? (c.interval ? `каждые ${c.interval >= 60 ? Math.round(c.interval / 60) + ' мин' : c.interval + ' с'}` : '') : 'не отвечает';
    return `<div class="card ${down ? 'bad' : ''}"><div class="label">${esc(c.label)}</div>
      <div class="value">${up}<small> / ${nodes.length} работают</small></div><div class="sub">${esc(sub)}</div></div>`;
  }).join('') || '<div class="card"><div class="label">Чекеры не настроены</div></div>';

  $('#status-table thead').innerHTML = `<tr><th>Узел</th>${checkers.map((c) => `<th>${esc(c.label)}</th>`).join('')}<th>Проверен</th></tr>`;
  $('#status-table tbody').innerHTML = nodes.map((n) => {
    const rs = checkers.map((c) => n.results[c.id]);
    const down = rs.some((r) => r && r.lastCheck && !r.online);
    const last = Math.max(0, ...rs.map((r) => (r?.lastCheck || 0) * 1000));
    return `<tr class="${down ? 'down' : ''}"><td class="name">${esc(n.name)}</td>${rs.map((r) => `<td>${cell(r)}</td>`).join('')}<td class="num muted">${ago(last)}</td></tr>`;
  }).join('') || `<tr><td colspan="${checkers.length + 2}" class="muted">Узлы не выбраны. Откройте «Настройки».</td></tr>`;

  const hidden = data.nodes.length - nodes.length;
  $('#status-foot').textContent = `Обновлено ${new Date(data.now).toLocaleTimeString('ru-RU')}` + (hidden ? ` · не проверяются: ${hidden}` : '');
}

function renderSettings() {
  const sel = draft ?? new Set(data.nodes.filter((n) => n.selected).map((n) => n.key));
  $('#node-list').innerHTML = data.nodes.map((n) => `<li><label>
      <input type="checkbox" value="${esc(n.key)}" ${sel.has(n.key) ? 'checked' : ''}>
      <span>${esc(n.key)}</span><span class="host">${esc(n.host)}${n.port ? ':' + esc(n.port) : ''}</span>
    </label></li>`).join('') || '<li class="muted">В подписке нет узлов</li>';
  $('#auto-add').checked = draftAuto ?? data.settings.autoAddNew;
  $('#save').disabled = draft === null && draftAuto === null;

  const s = data.subscription;
  $('#sub-info').textContent = `Узлов в подписке: ${data.nodes.length}. Чекерам отдано: ${data.writtenCount}. `
    + `Последняя успешная загрузка: ${ago(s.lastSuccess)}.`;
}

function render() {
  renderAlerts();
  renderStatus();
  renderSettings();
}

async function load() {
  try {
    data = await api('/api/state');
    render();
  } catch (e) {
    $('#alerts').innerHTML = `<div class="alert err">Панель не отвечает: ${esc(e.message)}</div>`;
  }
}

document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === b));
  $('#tab-status').hidden = b.dataset.tab !== 'status';
  $('#tab-settings').hidden = b.dataset.tab !== 'settings';
}));

function currentChecked() {
  return new Set([...document.querySelectorAll('#node-list input:checked')].map((i) => i.value));
}

$('#node-list').addEventListener('change', () => { draft = currentChecked(); renderSettings(); $('#save-msg').textContent = ''; });
$('#auto-add').addEventListener('change', (e) => { draftAuto = e.target.checked; renderSettings(); });
$('#sel-all').addEventListener('click', () => { draft = new Set(data.nodes.map((n) => n.key)); renderSettings(); });
$('#sel-none').addEventListener('click', () => { draft = new Set(); renderSettings(); });

$('#save').addEventListener('click', async () => {
  const msg = $('#save-msg');
  try {
    $('#save').disabled = true;
    data = await api('/api/settings', {
      selected: [...(draft ?? new Set(data.nodes.filter((n) => n.selected).map((n) => n.key)))],
      autoAddNew: draftAuto ?? data.settings.autoAddNew,
    });
    draft = null; draftAuto = null;
    render();
    msg.textContent = 'Сохранено. Чекеры подхватят список в течение 30 секунд и сразу проверят узлы.';
  } catch (e) {
    msg.textContent = e.message;
    $('#save').disabled = false;
  }
});

$('#refresh').addEventListener('click', async () => {
  const b = $('#refresh');
  b.disabled = true;
  try { data = await api('/api/refresh', {}); render(); }
  catch (e) { $('#sub-info').textContent = e.message; }
  finally { b.disabled = false; }
});

load();
setInterval(load, 10000);
