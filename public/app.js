'use strict';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let data = null;
let history = null;
let histChecker = null;
let draftGroups = null; // несохранённые настройки
let draftBridges = null;
let draftAuto = null;
let draftCheckers = null; // { id: { поле: значение } }

const INTERVALS = [60, 120, 300, 600, 900, 1800, 3600, 7200, 21600, 43200, 86400];
const TIMEOUTS = [3, 5, 10, 15, 30];
const SPEEDS = [0.25, 0.5, 1, 2, 5, 10];
const URL_PRESETS = [
  ['http://cp.cloudflare.com/generate_204', 'Cloudflare — просто есть ли интернет'],
  ['http://www.gstatic.com/generate_204', 'Google — просто есть ли интернет'],
  ['https://www.youtube.com/generate_204', 'YouTube'],
  ['https://www.instagram.com/robots.txt', 'Instagram'],
];
const STATUS_BYTES = 8 * 1024; // запрос generate_204 через прокси с рукопожатием TLS

// ---------- форматирование ----------

const num = (v) => String(v).replace('.', ',');
function human(sec) {
  if (sec % 3600 === 0) return `${sec / 3600} ч`;
  if (sec % 60 === 0) return `${sec / 60} мин`;
  return `${sec} с`;
}
const every = (sec) => (!sec ? '' : { 60: 'каждую минуту', 3600: 'каждый час', 86400: 'раз в сутки' }[sec] || `каждые ${human(sec)}`);
function size(bytes) {
  const g = bytes / 1024 ** 3;
  if (g >= 10) return `${Math.round(g)} ГБ`;
  if (g >= 0.1) return `${num(g.toFixed(1))} ГБ`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} МБ`;
}
function ago(ms) {
  if (!ms) return '—';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s} с назад`;
  if (s < 3600) return `${Math.round(s / 60)} мин назад`;
  if (s < 86400) return `${Math.round(s / 3600)} ч назад`;
  return new Date(ms).toLocaleString('ru-RU');
}
function duration(sec) {
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return `${sec} с`;
  const m = Math.round(sec / 60);
  if (m < 60) return `${m} мин`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} ч ${m % 60} мин`;
  return `${Math.floor(h / 24)} д ${h % 24} ч`;
}
const when = (sec) => new Date(sec * 1000).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const pct = (r) => (r === null || r === undefined ? null : r * 100);
function pctText(p) {
  if (p === null) return '—';
  if (p >= 99.95) return '100 %';
  return `${num(p >= 99 ? p.toFixed(2) : p.toFixed(1))} %`;
}
const pctClass = (p) => (p === null ? '' : p >= 99 ? 'good' : p >= 95 ? 'mid' : 'low');

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
  return j;
}

const active = () => data.checkers.filter((c) => c.settings.enabled);

// ---------- статус ----------

function renderAlerts() {
  const a = [];
  if (data.subscription.error) a.push(['err', data.subscription.error + (data.subscription.fromCache ? ' Показан сохранённый список.' : '')]);
  if (data.warning) a.push(['warn', data.warning]);
  for (const c of active()) if (!c.ok) a.push(['err', `Чекер «${c.label}» не отвечает: ${c.error}. Если он только что перезапускался — подождите несколько секунд.`]);
  $('#alerts').innerHTML = a.map(([t, m]) => `<div class="alert ${t}">${esc(m)}</div>`).join('');
}

function mark(r, small) {
  if (!r) return `<span class="st wait"><span class="dot"></span>${small ? '—' : 'нет данных'}</span>`;
  if (!r.lastCheck) return `<span class="st wait"><span class="dot"></span>${small ? 'ждёт' : 'ожидает проверки'}</span>`;
  const pend = r.pending ? ' pending' : '';
  const chk = r.pending ? '<span class="chk">проверяется</span>' : '';
  return r.online
    ? `<span class="st ok${pend}"><span class="dot"></span>${r.latencyMs} мс${chk}</span>`
    : `<span class="st bad${pend}"><span class="dot"></span>недоступен${chk}</span>`;
}

function cell(member) {
  const [first, ...rest] = active();
  if (!first) return '—';
  return mark(member.results[first.id]) + rest.map((c) =>
    `<span class="line2"><span class="mlabel">${esc(c.label.toLowerCase())}</span>${mark(member.results[c.id], true)}</span>`).join('');
}

const isDown = (m) => Object.values(m.results).some((r) => r && r.lastCheck && !r.online);
function rowState(ms) {
  const down = ms.filter(isDown).length;
  if (!down) return '';
  return down === ms.length ? 'down' : 'degraded';
}
const lastOf = (ms) => Math.max(0, ...ms.flatMap((m) => Object.values(m.results).filter((r) => !r?.pending).map((r) => (r?.lastCheck || 0) * 1000)));

function renderStatus() {
  const checkers = active();
  const bridges = data.bridges.filter((b) => b.selected);
  const groups = data.groups.filter((g) => g.selected);
  const checked = groups.flatMap((g) => g.members.filter((m) => m.checked));

  $('#summary').innerHTML = checkers.map((c) => {
    const vals = checked.map((m) => m.results[c.id]).filter((r) => r && r.lastCheck);
    const up = vals.filter((r) => r.online).length;
    const sub = !c.ok ? 'не отвечает'
      : c.id === 'download' ? `${every(c.interval)} · не медленнее ${num(c.settings.minSpeed)} Мбит/с`
      : `${every(c.interval)} · таймаут ${c.settings.timeout} с`;
    return `<div class="card ${vals.length - up ? 'bad' : ''}"><div class="label">${esc(c.label)}</div>
      <div class="value">${up}<small> / ${checked.length} работают</small></div>
      <div class="sub">${esc(sub)}</div></div>`;
  }).join('') || '<div class="card"><div class="label">Все проверки выключены</div></div>';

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
  if (checkers.length > 1) legend.push(`В ячейке сверху — ${checkers[0].label.toLowerCase()}, ниже — ${checkers.slice(1).map((c) => c.label.toLowerCase()).join(', ')}.`);
  if (bridges.some((b) => b.self)) legend.push('«Самопроверка»: этот мост — тот же сервер, где работает панель. Колонка показывает путь от моста до зарубежного узла, но не то, доступен ли мост клиентам.');
  if (bridges.length) legend.push('Жёлтое подключение — часть мостов не работает, но балансировщик уводит клиентов на живые; красное — не работает ни один. Если красная вся колонка — недоступен сам мост.');
  $('#legend').textContent = legend.join(' ');

  const off = data.groups.length - groups.length;
  $('#status-foot').textContent = `Обновлено ${new Date(data.now).toLocaleTimeString('ru-RU')}` + (off ? ` · подключений не проверяется: ${off}` : '');
}

// ---------- настройки ----------

const selectedSet = (items, key) => new Set(items.filter((x) => x.selected).map((x) => x[key]));
const cs = (c) => ({ ...c.settings, ...draftCheckers?.[c.id] }); // настройки чекера с учётом черновика

function options(list, cur, label) {
  return [...new Set([...list, cur].filter((v) => v !== undefined && v !== null))].sort((a, b) => a - b)
    .map((v) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${esc(label(v))}</option>`).join('');
}

function checkerPanel(c) {
  const s = cs(c);
  const nodes = data.writtenCount;
  const fields = [];
  fields.push(`<label>Частота</label><div class="field"><select data-c="${c.id}" data-f="interval">${options(INTERVALS, s.interval, every)}</select></div>`);
  let perCheck;
  if (c.id === 'download') {
    const t = Math.ceil((data.downloadBytes * 8) / (s.minSpeed * 1e6)) + 3;
    perCheck = data.downloadBytes * 1.05;
    fields.push(`<label>Минимальная скорость</label><div class="field">
      <select data-c="${c.id}" data-f="minSpeed">${options(SPEEDS, s.minSpeed, (v) => `${num(v)} Мбит/с`)}</select>
      <span class="muted">узел должен скачать 1 МБ быстрее чем за ${t} с</span></div>`);
  } else {
    perCheck = STATUS_BYTES;
    fields.push(`<label>Таймаут</label><div class="field"><select data-c="${c.id}" data-f="timeout">${options(TIMEOUTS, s.timeout, (v) => `${v} с`)}</select>
      <span class="muted">не ответил за это время — недоступен</span></div>`);
    const preset = URL_PRESETS.some(([u]) => u === s.url);
    const custom = draftCheckers?.[c.id]?.customUrl || !preset;
    fields.push(`<label>Что открывать</label><div class="field">
      <select data-c="${c.id}" data-f="urlPreset">${URL_PRESETS.map(([u, l]) => `<option value="${esc(u)}" ${!custom && u === s.url ? 'selected' : ''}>${esc(l)}</option>`).join('')}
        <option value="" ${custom ? 'selected' : ''}>Свой адрес…</option></select>
      ${custom ? `<input type="text" data-c="${c.id}" data-f="url" value="${esc(s.url)}" placeholder="https://example.com/">` : ''}</div>`);
  }
  const day = s.interval ? nodes * perCheck * (86400 / s.interval) : 0;
  fields.push(`<span class="muted est">≈ ${size(day)} в сутки, ${size(day * 30)} в месяц на ${nodes} узлов</span>`);
  return `<div class="panel ${s.enabled ? '' : 'off'}">
    <div class="panel-head"><h2>Проверка: ${esc(c.label.toLowerCase())}</h2>
      <label class="toggle"><input type="checkbox" data-c="${c.id}" data-f="enabled" ${s.enabled ? 'checked' : ''}> включена</label></div>
    <div class="form-grid">${fields.join('')}</div></div>`;
}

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

  // не перерисовываем поле, в котором сейчас печатают
  const focused = document.activeElement?.dataset?.f === 'url';
  if (!focused) $('#checker-settings').innerHTML = data.checkers.map(checkerPanel).join('');

  $('#save').disabled = draftGroups === null && draftBridges === null && draftAuto === null && draftCheckers === null;
  const s = data.subscription;
  $('#sub-current').textContent = s.url ? `сейчас ${s.url}` : '';
  $('#sub-info').textContent = s.url
    ? `Подключений: ${data.groups.length}, мостов: ${data.bridges.length}. `
      + `Чекеры проверяют узлов: ${data.writtenCount}. Последняя успешная загрузка: ${ago(s.lastSuccess)}.`
    : 'Ссылка на подписку не задана — вставьте её ниже.';
  $('#sub-save').textContent = s.url ? 'Сменить' : 'Сохранить';
  $('#refresh').disabled = !s.url;
}

function setDraft(id, field, value) {
  draftCheckers = { ...(draftCheckers || {}), [id]: { ...(draftCheckers?.[id] || {}), [field]: value } };
  $('#save-msg').textContent = '';
}

// ---------- история ----------

function bridgeLabel(host) {
  return history?.bridges.find((b) => b.host === host)?.label || data?.bridges.find((b) => b.host === host)?.label || host;
}

function upCell(u) {
  const d = pct(u?.day?.ratio), w = pct(u?.week?.ratio);
  if (d === null && w === null) return '<span class="muted">нет данных</span>';
  return `<span class="up ${pctClass(d)}">${pctText(d)}</span><span class="up-week">7 дней: ${pctText(w)}</span>`;
}

function renderHistory() {
  if (!history) return;
  const ids = history.checkers.map((c) => c.id);
  if (!ids.includes(histChecker)) histChecker = ids[0] || null;
  $('#hist-checker').innerHTML = history.checkers.map((c) =>
    `<button data-hc="${esc(c.id)}" class="${c.id === histChecker ? 'active' : ''}">${esc(c.label)}</button>`).join('');

  const bridges = history.bridges;
  const balanced = history.groups.filter((g) => !g.standalone);
  const single = history.groups.filter((g) => g.standalone);
  const u = (m) => m?.uptime?.[histChecker];

  // мост целиком: все проверки через него, по всем подключениям
  const total = (host, period) => {
    let ok = 0, n = 0;
    for (const g of balanced) {
      const x = u(g.members.find((m) => m.host === host))?.[period];
      if (x) { ok += x.ratio * x.checks; n += x.checks; }
    }
    return n ? { ratio: ok / n } : null;
  };
  $('#hist-table thead').innerHTML = `<tr><th>Подключение</th>${bridges.map((b) => `<th>${esc(b.label)}${b.self ? '<span class="badge">самопроверка</span>' : ''}</th>`).join('')}</tr>`;
  const rows = [];
  if (balanced.length && bridges.length) {
    rows.push(`<tr><td class="name">Мост целиком</td>${bridges.map((b) => `<td class="cell">${upCell({ day: total(b.host, 'day'), week: total(b.host, 'week') })}</td>`).join('')}</tr>`);
  }
  for (const g of balanced) {
    rows.push(`<tr><td class="name">${esc(g.key)}</td>${bridges.map((b) => {
      const m = g.members.find((x) => x.host === b.host);
      return m ? `<td class="cell">${upCell(u(m))}</td>` : '<td class="off">—</td>';
    }).join('')}</tr>`);
  }
  if (single.length) {
    rows.push(`<tr class="section"><td colspan="${bridges.length + 1}">Отдельные подключения</td></tr>`);
    for (const g of single) rows.push(`<tr><td class="name">${esc(g.key)}</td><td class="cell" colspan="${bridges.length || 1}">${upCell(u(g.members[0]))} <span class="muted">· ${esc(g.members[0].host)}</span></td></tr>`);
  }
  $('#hist-table tbody').innerHTML = rows.join('') || '<tr><td class="muted">Пока нет данных</td></tr>';
  $('#hist-legend').textContent = `Доля удачных проверок за сутки, ниже — за 7 дней. История хранится ${history.keepDays} дней.`;

  // сбои: одновременные сбои одного моста по многим подключениям сворачиваем в одну строку
  const items = [];
  for (const x of history.incidents) {
    const prev = items.find((it) => it.checker === x.checker && it.host === x.host && Math.abs(it.start - x.start) <= 180);
    if (prev) {
      prev.groups.push(x.group);
      prev.end = prev.end === null || x.end === null ? null : Math.max(prev.end, x.end);
      prev.start = Math.min(prev.start, x.start);
    } else items.push({ ...x, groups: [x.group] });
  }
  const now = history.now / 1000;
  const labelOf = (id) => history.checkers.find((c) => c.id === id)?.label || id;
  const many = history.checkers.length > 1;
  $('#incidents').innerHTML = items.slice(0, 100).map((it) => {
    const host = bridgeLabel(it.host);
    const isBridge = history.bridges.some((b) => b.host === it.host);
    const title = it.groups.length > 1
      ? `${esc(host)}: не работал для ${it.groups.length} подключений`
      : `${esc(it.groups[0])}${isBridge ? ` через ${esc(host)}` : ''}`;
    const sub = [many ? labelOf(it.checker) : '', it.groups.length > 1 ? it.groups.join(', ') : ''].filter(Boolean).join(' · ');
    const dur = it.end === null
      ? `<span class="live">продолжается, ${duration(now - it.start)}</span>`
      : duration(it.end - it.start);
    return `<li><span class="when">${when(it.start)}</span><span>${title}${sub ? `<span class="sub">${esc(sub)}</span>` : ''}</span><span class="dur">${dur}</span></li>`;
  }).join('') || `<li class="muted">Сбоев не было. Сбоем считается ${history.failsToOpen} и больше неудачных проверок подряд.</li>`;
}

async function loadHistory() {
  try {
    history = await api('/api/history');
    renderHistory();
  } catch (e) {
    $('#incidents').innerHTML = `<li class="muted">Не удалось загрузить историю: ${esc(e.message)}</li>`;
  }
}

// ---------- общее ----------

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

let currentTab = 'status';
document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => {
  currentTab = b.dataset.tab;
  document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === b));
  for (const t of ['status', 'history', 'settings']) $(`#tab-${t}`).hidden = t !== currentTab;
  if (currentTab === 'history') loadHistory();
}));

$('#hist-checker').addEventListener('click', (e) => {
  const id = e.target.dataset?.hc;
  if (id) { histChecker = id; renderHistory(); }
});

const checkedOf = (kind) => new Set([...document.querySelectorAll(`input[data-kind=${kind}]:checked`)].map((i) => i.value));

document.addEventListener('change', (e) => {
  const t = e.target;
  const kind = t.dataset?.kind;
  if (kind === 'bridge') draftBridges = checkedOf('bridge');
  else if (kind === 'group') draftGroups = checkedOf('group');
  else if (t.dataset?.c) {
    const { c, f } = t.dataset;
    if (f === 'enabled') setDraft(c, 'enabled', t.checked);
    else if (f === 'urlPreset') {
      if (t.value) { setDraft(c, 'url', t.value); setDraft(c, 'customUrl', false); }
      else setDraft(c, 'customUrl', true);
    } else if (f === 'url') setDraft(c, 'url', t.value.trim());
    else setDraft(c, f, Number(t.value));
  } else return;
  $('#save-msg').textContent = '';
  renderSettings();
});
document.addEventListener('input', (e) => {
  if (e.target.dataset?.f === 'url') { setDraft(e.target.dataset.c, 'url', e.target.value.trim()); $('#save').disabled = false; }
});
$('#auto-add').addEventListener('change', (e) => { draftAuto = e.target.checked; renderSettings(); });
$('#sel-all').addEventListener('click', () => { draftGroups = new Set(data.groups.map((g) => g.key)); renderSettings(); });
$('#sel-none').addEventListener('click', () => { draftGroups = new Set(); renderSettings(); });

$('#save').addEventListener('click', async () => {
  const msg = $('#save-msg');
  try {
    $('#save').disabled = true;
    let checkers;
    if (draftCheckers) {
      checkers = {};
      for (const [id, d] of Object.entries(draftCheckers)) {
        const { customUrl, ...rest } = d;
        if (Object.keys(rest).length) checkers[id] = rest;
      }
    }
    data = await api('/api/settings', {
      groups: [...(draftGroups ?? selectedSet(data.groups, 'key'))],
      bridges: [...(draftBridges ?? selectedSet(data.bridges, 'host'))],
      autoAddNew: draftAuto ?? data.settings.autoAddNew,
      ...(checkers && Object.keys(checkers).length ? { checkers } : {}),
    });
    const restarted = !!checkers && Object.keys(checkers).length > 0;
    draftGroups = null; draftBridges = null; draftAuto = null; draftCheckers = null;
    render();
    msg.textContent = restarted
      ? 'Сохранено. Чекер с новыми настройками перезапустится в течение 5 секунд и сразу проверит узлы.'
      : 'Сохранено. Чекеры подхватят изменения в течение 30 секунд и сразу проверят узлы.';
  } catch (e) {
    msg.textContent = e.message;
    $('#save').disabled = false;
  }
});

$('#check-now').addEventListener('click', async () => {
  const b = $('#check-now');
  b.disabled = true;
  try {
    data = await api('/api/check', {});
    render();
    $('#check-msg').textContent = 'Проверка запущена: результаты появятся в течение минуты.';
  } catch (e) {
    $('#check-msg').textContent = e.message;
  }
  setTimeout(() => { b.disabled = false; $('#check-msg').textContent = ''; }, 30000);
});

$('#sub-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const b = $('#sub-save');
  const msg = $('#sub-msg');
  b.disabled = true;
  msg.textContent = 'Загружаю подписку…';
  msg.className = 'muted';
  try {
    data = await api('/api/subscription', { url: $('#sub-url').value });
    $('#sub-url').value = '';
    msg.textContent = 'Ссылка сохранена, подписка загружена.';
    render();
  } catch (e) {
    msg.textContent = e.message;
    msg.className = 'err-text';
  } finally {
    b.disabled = false;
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
setInterval(() => { load(); if (currentTab === 'history') loadHistory(); }, 10000);
