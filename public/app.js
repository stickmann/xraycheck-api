'use strict';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let data = null;
let details = null; // подробности для раскрытых строк
const expanded = new Set(JSON.parse(localStorage.getItem('xc-expanded') || '[]'));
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

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
  return j;
}

// проверки, как они видны в таблице: у доступности — по одной на каждый адрес
const active = () => data.probes;
const baseOf = (p) => data.checkers.find((c) => c.id === p.base) || { settings: {} };

// ---------- статус ----------

function renderAlerts() {
  const a = [];
  if (data.subscription.error) a.push(['err', data.subscription.error + (data.subscription.fromCache ? ' Показан сохранённый список.' : '')]);
  if (data.warning) a.push(['warn', data.warning]);
  for (const c of active()) if (!c.ok) a.push(['err', `Чекер «${c.label}» не отвечает: ${c.error}. Если он только что перезапускался — подождите несколько секунд.`]);
  $('#alerts').innerHTML = a.map(([t, m]) => `<div class="alert ${t}">${esc(m)}</div>`).join('');
}

// Узел не работает, если не прошла главная проверка — первая в списке (обычно «есть ли интернет»).
// Ошибка остальных адресов (например, не открылся Instagram) видна в их строке, но узел мёртвым не делает.
const isDown = (m) => {
  const main = active()[0];
  const r = main && m.results[main.id];
  return !!(r && r.lastCheck && !r.online);
};
function rowState(ms) {
  const down = ms.filter(isDown).length;
  if (!down) return '';
  return down === ms.length ? 'down' : 'degraded';
}
const lastOf = (ms) => Math.max(0, ...ms.flatMap((m) => Object.values(m.results).filter((r) => !r?.pending).map((r) => (r?.lastCheck || 0) * 1000)));
const bridgeLabel = (host) => data.bridges.find((b) => b.host === host)?.label || host;
const tm = (sec) => new Date(sec * 1000).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

// цвет одной проверки: ok — работает, warn — медленно, bad — ошибка, none — не было
const level = (ok, latencyMs) => (!ok ? 'bad' : latencyMs > data.slowMs ? 'warn' : 'ok');

function cellTitle(p) {
  const s = baseOf(p).settings;
  if (p.base === 'download') return `Скачивание 1 МБ не медленнее ${num(s.minSpeed)} Мбит/с. Число — время до первого байта: скорость xray-checker не сообщает.`;
  return `Открывает ${p.target} через узел. Число — время до первого байта ответа, таймаут ${s.timeout} с.`;
}

// строка проверки в ячейке: подпись, последний замер, 10 последних проверок
function checkLine(m, p) {
  const r = m.results[p.id];
  const recent = m.recent?.[p.id] || [];
  const dots = Array.from({ length: 10 }, (_, i) => recent[i - (10 - recent.length)]);
  const dotsHtml = dots.map((x) => (x
    ? `<i class="h ${level(x.ok, x.latencyMs)}" title="${tm(x.t)} · ${x.ok ? `${x.latencyMs} мс` : 'ошибка'}"></i>`
    : '<i class="h none" title="проверки ещё не было"></i>')).join('');
  let v;
  if (!r?.lastCheck) v = `<span class="muted">${r ? 'ждёт' : '—'}</span>`;
  else if (!r.online) v = '<span class="t-bad">ошибка</span>';
  else v = `<span class="t-${level(true, r.latencyMs)}">${r.latencyMs} мс</span>`;
  return `<div class="ln${r?.pending ? ' pending' : ''}" title="${esc(cellTitle(p))}${r?.pending ? ' Сейчас проверяется.' : ''}">
    <span class="lb">${esc(p.label)}</span><span class="lv">${v}</span><span class="hist">${dotsHtml}</span></div>`;
}

function renderStatus() {
  const checkers = active();
  const bridges = data.bridges.filter((b) => b.selected);
  const groups = data.groups.filter((g) => g.selected);
  const checked = groups.flatMap((g) => g.members.filter((m) => m.checked));

  $('#summary').innerHTML = checkers.map((c) => {
    const vals = checked.map((m) => m.results[c.id]).filter((r) => r && r.lastCheck);
    const up = vals.filter((r) => r.online).length;
    const bs = baseOf(c).settings;
    const sub = !c.ok ? 'не отвечает'
      : c.base === 'download' ? `${every(c.interval)} · не медленнее ${num(bs.minSpeed)} Мбит/с`
      : `${every(c.interval)} · таймаут ${bs.timeout} с`;
    return `<div class="card ${vals.length - up ? 'bad' : ''}"><div class="label">${esc(c.label)}</div>
      <div class="value">${up}<small> / ${checked.length} работают</small></div>
      <div class="sub">${esc(sub)}</div></div>`;
  }).join('') || '<div class="card"><div class="label">Все проверки выключены</div></div>';

  const nc = 1; // по столбцу на мост, проверки — строками в ячейке
  const ncols = 2 + Math.max(1, bridges.length);
  const bridgeHead = bridges.map((b) => `<th class="bh sep">${esc(b.label)}${b.self ? '<span class="badge" title="Мост — этот же сервер">самопроверка</span>' : ''}
      ${b.label !== b.host ? `<span class="host-sub">${esc(b.host)}</span>` : ''}</th>`).join('') || '<th></th>';
  $('#status-table thead').innerHTML = `<tr><th>Подключение</th>${bridgeHead}<th>Проверено</th></tr>`;

  const cellsFor = (m) => `<td class="cc sep">${checkers.map((c) => checkLine(m, c)).join('') || '<span class="muted">—</span>'}</td>`;
  const rows = [];
  const row = (g, ms, cells) => {
    const open = expanded.has(g.key);
    rows.push(`<tr class="grow ${rowState(ms)}${open ? ' opened' : ''}" data-g="${esc(g.key)}">
      <td class="name"><span class="arr">${open ? '▾' : '▸'}</span>${esc(g.name)}${g.standalone ? `<span class="host-sub">${esc(g.members[0].host)}</span>` : ''}</td>
      ${cells}<td class="num muted">${ago(lastOf(ms))}</td></tr>`);
    if (open) rows.push(`<tr class="detail"><td colspan="${ncols}">${detailBlock(g)}</td></tr>`);
  };
  const balanced = groups.filter((g) => !g.standalone);
  const single = groups.filter((g) => g.standalone);
  for (const g of balanced) {
    const ms = g.members.filter((m) => m.checked);
    const cells = bridges.map((b) => {
      const m = g.members.find((x) => x.host === b.host);
      return m?.checked ? cellsFor(m) : `<td class="off sep" colspan="${nc}">—</td>`;
    }).join('');
    row(g, ms, cells || `<td colspan="${nc}"></td>`);
  }
  if (single.length) {
    if (balanced.length) rows.push(`<tr class="section"><td colspan="${ncols}">Отдельные подключения</td></tr>`);
    for (const g of single) {
      const m = g.members[0];
      const rest = (Math.max(1, bridges.length) - 1) * nc;
      row(g, [m], cellsFor(m) + (rest ? `<td colspan="${rest}"></td>` : ''));
    }
  }
  $('#status-table tbody').innerHTML = rows.join('') || `<tr><td colspan="${ncols}" class="muted">Ничего не выбрано. Откройте «Настройки».</td></tr>`;

  const legend = [];
  if (bridges.some((b) => b.self)) legend.push('«Самопроверка»: этот мост — тот же сервер, где работает панель. Колонка показывает путь от моста до зарубежного узла, но не то, доступен ли мост клиентам.');
  if (bridges.length) legend.push(`Жёлтое подключение — часть мостов не работает, но балансировщик уводит клиентов на живые; красное — не работает ни один. Цвет подключения — по проверке «${active()[0]?.label || ''}» (первая в списке).`);
  $('#legend').innerHTML = `<span>Нажмите на подключение, чтобы раскрыть подробности. Кружки — последние 10 проверок, справа самая свежая:</span>
    <span><i class="h ok"></i>работает</span><span><i class="h warn"></i>медленно, дольше ${num(data.slowMs / 1000)} с</span>
    <span><i class="h bad"></i>ошибка</span><span><i class="h none"></i>ещё не проверялось</span>`
    + (legend.length ? `<span class="legend-text">${esc(legend.join(' '))}</span>` : '');

  const off = data.groups.length - groups.length;
  $('#status-foot').textContent = `Обновлено ${new Date(data.now).toLocaleTimeString('ru-RU')}` + (off ? ` · подключений не проверяется: ${off}` : '');
}

// ---------- подробности по подключению ----------

function bars(hours) {
  return `<div class="bars">${hours.map((h) => {
    const span = `${tm(h.t)}–${tm(h.t + 3600)}`;
    if (!h.total) return `<b class="none" title="${span} · проверок не было"></b>`;
    const fails = h.total - h.ok;
    const title = `${span} · проверок: ${h.total}${fails ? `, ошибок: ${fails}` : ''}${h.avgLatencyMs !== null ? ` · ≈ ${h.avgLatencyMs} мс` : ''}`;
    if (fails === h.total) return `<b class="bad" style="height:100%" title="${title}"></b>`;
    // высота — средняя задержка; красная часть снизу — доля ошибок в этом часе
    const height = Math.max(fails ? 40 : 15, Math.min(100, (h.avgLatencyMs / (data.slowMs * 1.5)) * 100));
    const okCls = level(true, h.avgLatencyMs);
    const inner = fails ? `<span class="${okCls}" style="flex:${h.ok}"></span><span class="bad" style="flex:${fails}"></span>` : `<span class="${okCls}" style="flex:1"></span>`;
    return `<b class="stack" style="height:${Math.round(height)}%" title="${title}">${inner}</b>`;
  }).join('')}</div>`;
}

// одиночные ошибки за сутки: снижают процент, но сбоем не считаются
function failNote(x) {
  const fails = x.day ? Math.round(x.day.checks * (1 - x.day.ratio)) : 0;
  if (!fails) return '';
  const last = x.lastFail ? ` · последняя ${when(x.lastFail)}` : '';
  return `<div class="dnote">ошибок за сутки: ${fails}${last}</div>`;
}

function detailBlock(g) {
  const d = details?.groups.find((x) => x.key === g.key);
  if (!d) return '<div class="muted dload">Загрузка…</div>';
  const checkers = active();
  const now = details.now / 1000;
  const cards = d.members.map((m) => {
    const since = Math.min(...checkers.map((c) => m.checks[c.id]?.openSince ?? Infinity));
    const down = Number.isFinite(since);
    const title = g.standalone ? esc(m.host) : esc(bridgeLabel(m.host));
    const lines = checkers.map((c) => {
      const x = m.checks[c.id];
      if (!x) return '';
      const dp = pct(x.day?.ratio), wp = pct(x.week?.ratio);
      const lat = x.day?.avgLatencyMs;
      return `<div class="drow"><span class="dl">${esc(c.label)}</span>
        <span><span class="up ${dp !== null && dp < 95 ? 'u-bad' : dp !== null && dp < 99 ? 'u-mid' : ''}">${pctText(dp)}</span> <span class="muted">сутки</span> · ${pctText(wp)} <span class="muted">неделя</span></span>
        <span class="muted r">${lat ? `≈ ${lat} мс` : ''}</span></div>${bars(x.hours)}${failNote(x)}`;
    }).join('');
    return `<div class="dcard${down ? ' dbad' : ''}"><div class="dh">${title}${down ? `<span class="pill">не работает ${duration(now - since)}</span>` : ''}</div>
      ${lines}<div class="axis"><span>сутки назад</span><span>сейчас</span></div></div>`;
  }).join('');

  // один и тот же сбой у нескольких проверок — одной строкой
  const items = [];
  for (const x of d.incidents) {
    const prev = items.find((it) => it.host === x.host && Math.abs(it.start - x.start) <= 180);
    if (prev) {
      if (!prev.checkers.includes(x.checker)) prev.checkers.push(x.checker);
      prev.end = prev.end === null || x.end === null ? null : Math.max(prev.end, x.end);
      prev.start = Math.min(prev.start, x.start);
    } else items.push({ ...x, checkers: [x.checker] });
  }
  const labelOf = (id) => data.probes.find((c) => c.id === id)?.label
    || (id.startsWith('status:') ? id.slice(7).replace(/^https?:\/\/(www\.)?/, '').split('/')[0] : id);
  const inc = items.map((it) => `<li>
      <span class="when">${it.end === null ? `сейчас, с ${tm(it.start)}` : when(it.start)}</span>
      <span>${g.standalone ? '' : `через <b>${esc(bridgeLabel(it.host))}</b>`}</span>
      <span class="muted">${esc(it.checkers.map(labelOf).join(', '))}</span>
      <span class="dur${it.end === null ? ' t-bad' : ''}">${it.end === null ? `идёт ${duration(now - it.start)}` : duration(it.end - it.start)}</span></li>`).join('')
    || `<li class="muted">Сбоев не было. Сбой — ${details.failsToOpen} и больше неудачных проверок подряд; одиночные ошибки видны в карточках выше.</li>`;

  return `<div class="dgrid">${cards || '<div class="muted">Нет проверяемых узлов</div>'}</div>
    <div class="dsub">Сбои за 7 дней</div><ul class="dinc">${inc}</ul>`;
}

async function loadDetails() {
  if (!expanded.size) return;
  try {
    details = await api('/api/details');
    if (data) renderStatus();
  } catch { /* покажем при следующем обновлении */ }
}

$('#status-table').addEventListener('click', (e) => {
  const tr = e.target.closest('tr.grow');
  if (!tr) return;
  const key = tr.dataset.g;
  if (expanded.has(key)) expanded.delete(key); else expanded.add(key);
  localStorage.setItem('xc-expanded', JSON.stringify([...expanded]));
  renderStatus();
  if (expanded.has(key)) loadDetails();
});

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
    const urls = s.urls || [];
    const max = data.limits.urls;
    const rows = urls.map((url, i) => {
      const custom = isCustom(c, i);
      return `<div class="urow">
        <select data-c="${c.id}" data-f="urlPreset" data-i="${i}">${URL_PRESETS.map(([u, l]) => `<option value="${esc(u)}" ${!custom && u === url ? 'selected' : ''}>${esc(l)}</option>`).join('')}
          <option value="" ${custom ? 'selected' : ''}>Свой адрес…</option></select>
        ${custom ? `<input type="text" data-c="${c.id}" data-f="url" data-i="${i}" value="${esc(url)}" placeholder="https://example.com/">` : ''}
        ${urls.length > 1 ? `<button class="ghost" data-c="${c.id}" data-act="url-del" data-i="${i}" title="Убрать адрес">✕</button>` : ''}</div>`;
    }).join('');
    const add = urls.length < max
      ? `<div class="urow"><button class="ghost" data-c="${c.id}" data-act="url-add">+ Добавить адрес</button>
         <span class="muted">до ${max} адресов; каждый — отдельный процесс чекера, около 50 МБ памяти</span></div>` : '';
    fields.push(`<label>Что открывать</label><div class="field urls">${rows}${add}</div>`);
    perCheck *= Math.max(1, urls.length);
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

// свой адрес или из списка: в черновике помним выбор «Свой адрес…», даже пока поле пустое
function isCustom(c, i) {
  const flag = draftCheckers?.[c.id]?.customAt?.[i];
  if (flag !== undefined) return flag;
  return !URL_PRESETS.some(([u]) => u === cs(c).urls?.[i]);
}

function editUrls(id, fn) {
  const c = data.checkers.find((x) => x.id === id);
  const urls = [...(cs(c).urls || [])];
  const customAt = urls.map((_, i) => isCustom(c, i));
  fn(urls, customAt);
  setDraft(id, 'urls', urls);
  setDraft(id, 'customAt', customAt);
}

function setDraft(id, field, value) {
  draftCheckers = { ...(draftCheckers || {}), [id]: { ...(draftCheckers?.[id] || {}), [field]: value } };
  $('#save-msg').textContent = '';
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
  for (const t of ['status', 'settings']) $(`#tab-${t}`).hidden = t !== currentTab;
}));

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
      const i = Number(t.dataset.i);
      editUrls(c, (urls, customAt) => {
        if (t.value) { urls[i] = t.value; customAt[i] = false; } else customAt[i] = true;
      });
    } else if (f === 'url') {
      const i = Number(t.dataset.i);
      editUrls(c, (urls) => { urls[i] = t.value.trim(); });
    }
    else setDraft(c, f, Number(t.value));
  } else return;
  $('#save-msg').textContent = '';
  renderSettings();
});
document.addEventListener('input', (e) => {
  if (e.target.dataset?.f === 'url') {
    const i = Number(e.target.dataset.i);
    editUrls(e.target.dataset.c, (urls) => { urls[i] = e.target.value.trim(); });
    $('#save').disabled = false;
  }
});
$('#checker-settings').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const { c, act } = b.dataset;
  editUrls(c, (urls, customAt) => {
    if (act === 'url-del') { urls.splice(Number(b.dataset.i), 1); customAt.splice(Number(b.dataset.i), 1); }
    if (act === 'url-add') {
      const next = URL_PRESETS.find(([u]) => !urls.includes(u));
      urls.push(next ? next[0] : '');
      customAt.push(!next);
    }
  });
  renderSettings();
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
        const { customAt, ...rest } = d;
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
loadDetails();
setInterval(() => { load(); loadDetails(); }, 10000);
