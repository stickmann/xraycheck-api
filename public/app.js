'use strict';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let data = null;
let draftGroups = null; // несохранённые настройки
let draftBridges = null;
let draftAuto = null;
let draftIntervals = null; // { checkerId: секунды }

const PRESETS = [60, 120, 300, 600, 900, 1800, 3600, 7200, 21600, 43200, 86400];
// сколько чекер скачивает за одну проверку узла: порог PROXY_DOWNLOAD_MIN_SIZE (512 КБ) плюс заголовки и TLS
const DOWNLOAD_BYTES = 560 * 1024;
const STATUS_BYTES = 8 * 1024;

function human(sec) {
  if (sec % 3600 === 0) return `${sec / 3600} ч`;
  if (sec % 60 === 0) return `${sec / 60} мин`;
  return `${sec} с`;
}
function gb(bytes) {
  const v = bytes / 1024 ** 3;
  return v >= 10 ? `${Math.round(v)} ГБ` : v >= 0.1 ? `${v.toFixed(1).replace('.', ',')} ГБ` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} МБ`;
}

function ago(ms) {
  if (!ms) return '—';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s} с назад`;
  if (s < 3600) return `${Math.round(s / 60)} мин назад`;
  if (s < 86400) return `${Math.round(s / 3600)} ч назад`;
  return new Date(ms).toLocaleString('ru-RU');
}
const every = (sec) => (!sec ? '' : { 60: 'каждую минуту', 3600: 'каждый час', 86400: 'раз в сутки' }[sec] || `каждые ${human(sec)}`);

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
  if (data.subscription.error) a.push(['err', data.subscription.error + (data.subscription.fromCache ? ' Показан сохранённый список.' : '')]);
  if (data.warning) a.push(['warn', data.warning]);
  for (const c of data.checkers) if (!c.ok) a.push(['err', `Чекер «${c.label}» не отвечает: ${c.error}`]);
  $('#alerts').innerHTML = a.map(([t, m]) => `<div class="alert ${t}">${esc(m)}</div>`).join('');
}

// один результат одного чекера
function mark(r, small) {
  if (!r) return `<span class="st wait"><span class="dot"></span>${small ? '—' : 'нет данных'}</span>`;
  if (!r.lastCheck) return `<span class="st wait"><span class="dot"></span>${small ? 'ждёт' : 'ожидает проверки'}</span>`;
  return r.online
    ? `<span class="st ok"><span class="dot"></span>${r.latencyMs} мс</span>`
    : '<span class="st bad"><span class="dot"></span>недоступен</span>';
}

// ячейка: первый чекер крупно, остальные строкой ниже
function cell(member) {
  const [first, ...rest] = data.checkers;
  if (!first) return '—';
  return mark(member.results[first.id]) + rest.map((c) =>
    `<span class="line2"><span class="mlabel">${esc(c.label.toLowerCase())}</span>${mark(member.results[c.id], true)}</span>`).join('');
}

const isDown = (m) => Object.values(m.results).some((r) => r && r.lastCheck && !r.online);
// все мосты подключения недоступны — клиенты без связи; часть — балансировщик ещё спасает
function rowState(ms) {
  const down = ms.filter(isDown).length;
  if (!down) return '';
  return down === ms.length ? 'down' : 'degraded';
}
const lastOf = (ms) => Math.max(0, ...ms.flatMap((m) => Object.values(m.results).map((r) => (r?.lastCheck || 0) * 1000)));

function renderStatus() {
  const checkers = data.checkers;
  const bridges = data.bridges.filter((b) => b.selected);
  const groups = data.groups.filter((g) => g.selected);
  const checked = groups.flatMap((g) => g.members.filter((m) => m.checked));

  $('#summary').innerHTML = checkers.map((c) => {
    const vals = checked.map((m) => m.results[c.id]).filter((r) => r && r.lastCheck);
    const up = vals.filter((r) => r.online).length;
    return `<div class="card ${vals.length - up ? 'bad' : ''}"><div class="label">${esc(c.label)}</div>
      <div class="value">${up}<small> / ${checked.length} работают</small></div>
      <div class="sub">${esc(c.ok ? every(c.interval) : 'не отвечает')}</div></div>`;
  }).join('') || '<div class="card"><div class="label">Чекеры не настроены</div></div>';

  const first = checkers[0];
  const head = bridges.map((b) => {
    const ms = groups.filter((g) => !g.standalone).map((g) => g.members.find((m) => m.host === b.host)).filter((m) => m?.checked);
    const vals = first ? ms.map((m) => m.results[first.id]).filter((r) => r && r.lastCheck) : [];
    const up = vals.filter((r) => r.online).length;
    const down = vals.length > 0 && up === 0;
    return `<th class="${down ? 'bridge-down' : ''}">${esc(b.label)}${b.self ? '<span class="badge" title="Мост — этот же сервер">самопроверка</span>' : ''}
      ${b.label !== b.host ? `<span class="host-sub">${esc(b.host)}</span>` : ''}
      ${vals.length ? `<span class="col-sum">${up} / ${ms.length}</span>` : ''}</th>`;
  }).join('');
  const cols = bridges.length || 1;
  $('#status-table thead').innerHTML = `<tr><th>Подключение</th>${head || '<th></th>'}<th>Проверено</th></tr>`;

  const rows = [];
  const balanced = groups.filter((g) => !g.standalone);
  const single = groups.filter((g) => g.standalone);
  for (const g of balanced) {
    const ms = g.members.filter((m) => m.checked);
    const cells = bridges.map((b) => {
      const m = g.members.find((x) => x.host === b.host);
      return m?.checked ? `<td class="cell">${cell(m)}</td>` : '<td class="off">—</td>';
    }).join('');
    rows.push(`<tr class="${rowState(ms)}"><td class="name">${esc(g.name)}</td>${cells || '<td></td>'}<td class="num muted">${ago(lastOf(ms))}</td></tr>`);
  }
  if (single.length) {
    if (balanced.length) rows.push(`<tr class="section"><td colspan="${cols + 2}">Отдельные подключения</td></tr>`);
    for (const g of single) {
      const m = g.members[0];
      rows.push(`<tr class="${rowState([m])}"><td class="name">${esc(g.name)}</td>
        <td class="cell" colspan="${cols}">${cell(m)} <span class="muted">· ${esc(m.host)}</span></td>
        <td class="num muted">${ago(lastOf([m]))}</td></tr>`);
    }
  }
  $('#status-table tbody').innerHTML = rows.join('') || `<tr><td colspan="${cols + 2}" class="muted">Ничего не выбрано. Откройте «Настройки».</td></tr>`;

  const legend = [];
  if (checkers.length > 1) legend.push(`В ячейке сверху — ${checkers[0].label.toLowerCase()} (${every(checkers[0].interval)}), ниже — ${checkers.slice(1).map((c) => `${c.label.toLowerCase()} (${every(c.interval)})`).join(', ')}.`);
  if (bridges.some((b) => b.self)) legend.push('«Самопроверка»: этот мост — тот же сервер, где работает панель. Колонка показывает путь от моста до зарубежного узла, но не то, доступен ли мост клиентам.');
  if (bridges.length) legend.push('Жёлтое подключение — часть мостов не работает, но балансировщик уводит клиентов на живые; красное — не работает ни один. Если красная вся колонка — недоступен сам мост.');
  $('#legend').textContent = legend.join(' ');

  const off = data.groups.length - groups.length;
  $('#status-foot').textContent = `Обновлено ${new Date(data.now).toLocaleTimeString('ru-RU')}` + (off ? ` · подключений не проверяется: ${off}` : '');
}

const selectedSet = (items, key) => new Set(items.filter((x) => x.selected).map((x) => x[key]));

function renderSettings() {
  const bsel = draftBridges ?? selectedSet(data.bridges, 'host');
  const gsel = draftGroups ?? selectedSet(data.groups, 'key');
  $('#bridge-list').innerHTML = data.bridges.map((b) => `<li><label>
      <input type="checkbox" data-kind="bridge" value="${esc(b.host)}" ${bsel.has(b.host) ? 'checked' : ''}>
      <span>${esc(b.label)}${b.self ? '<span class="badge">самопроверка</span>' : ''}</span>
      ${b.label !== b.host ? `<span class="host">${esc(b.host)}</span>` : ''}
    </label></li>`).join('') || '<li class="muted">В подписке нет балансировщиков</li>';
  $('#group-list').innerHTML = data.groups.map((g) => `<li><label>
      <input type="checkbox" data-kind="group" value="${esc(g.key)}" ${gsel.has(g.key) ? 'checked' : ''}>
      <span>${esc(g.key)}</span>
      <span class="host">${g.standalone ? esc(g.members[0].host) : `мостов: ${g.members.length}`}</span>
    </label></li>`).join('') || '<li class="muted">В подписке нет подключений</li>';
  $('#auto-add').checked = draftAuto ?? data.settings.autoAddNew;
  renderIntervals();
  $('#save').disabled = draftGroups === null && draftBridges === null && draftAuto === null && draftIntervals === null;

  const s = data.subscription;
  $('#sub-info').textContent = `Подключений: ${data.groups.length}, мостов: ${data.bridges.length}. `
    + `Чекеры проверяют узлов: ${data.writtenCount}. Последняя успешная загрузка: ${ago(s.lastSuccess)}.`;
}

function renderIntervals() {
  const nodes = data.writtenCount;
  $('#interval-list').innerHTML = data.checkers.map((c) => {
    const cur = draftIntervals?.[c.id] ?? c.configured ?? c.interval;
    const opts = [...new Set([...PRESETS, cur].filter(Boolean))].sort((a, b) => a - b)
      .map((v) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${every(v)}</option>`).join('');
    const perCheck = c.id === 'download' ? DOWNLOAD_BYTES : STATUS_BYTES;
    const day = cur ? nodes * perCheck * (86400 / cur) : 0;
    const pending = c.configured && c.interval && c.configured !== c.interval ? ' · применяется…' : '';
    return `<div class="interval-row"><span class="what">${esc(c.label)}</span>
      <select data-checker="${esc(c.id)}">${cur ? '' : '<option value="">—</option>'}${opts}</select>
      <span class="muted">${cur ? `≈ ${gb(day)} в сутки, ${gb(day * 30)} в месяц (${nodes} узлов)` : 'чекер не отвечает'}${pending}</span></div>`;
  }).join('') || '<p class="muted">Чекеры не настроены</p>';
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

const checkedOf = (kind) => new Set([...document.querySelectorAll(`input[data-kind=${kind}]:checked`)].map((i) => i.value));

document.addEventListener('change', (e) => {
  const kind = e.target.dataset?.kind;
  if (kind === 'bridge') draftBridges = checkedOf('bridge');
  else if (kind === 'group') draftGroups = checkedOf('group');
  else return;
  $('#save-msg').textContent = '';
  renderSettings();
});
$('#auto-add').addEventListener('change', (e) => { draftAuto = e.target.checked; renderSettings(); });
$('#interval-list').addEventListener('change', (e) => {
  const id = e.target.dataset?.checker;
  if (!id || !e.target.value) return;
  draftIntervals = { ...(draftIntervals || {}), [id]: Number(e.target.value) };
  $('#save-msg').textContent = '';
  renderSettings();
});
$('#sel-all').addEventListener('click', () => { draftGroups = new Set(data.groups.map((g) => g.key)); renderSettings(); });
$('#sel-none').addEventListener('click', () => { draftGroups = new Set(); renderSettings(); });

$('#save').addEventListener('click', async () => {
  const msg = $('#save-msg');
  try {
    $('#save').disabled = true;
    data = await api('/api/settings', {
      groups: [...(draftGroups ?? selectedSet(data.groups, 'key'))],
      bridges: [...(draftBridges ?? selectedSet(data.bridges, 'host'))],
      autoAddNew: draftAuto ?? data.settings.autoAddNew,
      ...(draftIntervals ? { intervals: draftIntervals } : {}),
    });
    const intervalChanged = draftIntervals !== null;
    draftGroups = null; draftBridges = null; draftAuto = null; draftIntervals = null;
    render();
    msg.textContent = intervalChanged
      ? 'Сохранено. Чекер с новой частотой перезапустится в течение 10 секунд и сразу проверит узлы; до первой проверки в таблице будет «ожидает проверки».'
      : 'Сохранено. Чекеры подхватят изменения в течение 30 секунд и сразу проверят узлы.';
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
