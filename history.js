// История проверок: доступность по часам и журнал сбоев.
// Хранится в одном JSON-файле; размер ограничен сроком хранения, а не числом проверок.

const HOUR = 3600;
export const KEEP_DAYS = 30;
const MAX_INCIDENTS = 1000;
// Сбой открывается после стольких неудачных проверок подряд: одиночная ошибка — не сбой.
export const FAILS_TO_OPEN = 2;
// Сколько последних проверок хранить целиком (кружки в таблице).
export const RECENT = 10;

export function emptyHistory() {
  return { v: 1, series: {}, incidents: [] };
}

export const seriesKey = (checker, group, host) => `${checker}\n${group}\n${host}`;

// Записывает результат проверки. t — время проверки в секундах (lastCheck чекера).
// Возвращает true, если это новая проверка.
export function record(h, { checker, group, host, t, ok, latencyMs }) {
  const key = seriesKey(checker, group, host);
  const s = (h.series[key] ??= { last: 0, fails: 0, failSince: 0, open: false, hours: {} });
  if (!t || t <= s.last) return false;
  s.last = t;

  const hour = Math.floor(t / HOUR) * HOUR;
  const b = (s.hours[hour] ??= [0, 0, 0]); // [удачных, всего, сумма задержек удачных]
  b[1] += 1;
  if (ok) { b[0] += 1; b[2] += latencyMs || 0; }
  s.recent = [...(s.recent || []), [t, ok ? 1 : 0, ok ? latencyMs || 0 : 0]].slice(-RECENT);

  if (ok) {
    if (s.open) {
      const inc = findOpen(h, checker, group, host);
      if (inc) inc.end = t;
      s.open = false;
    }
    s.fails = 0;
    s.failSince = 0;
  } else {
    s.lastFail = t;
    if (!s.fails) s.failSince = t;
    s.fails += 1;
    if (!s.open && s.fails >= FAILS_TO_OPEN) {
      h.incidents.push({ checker, group, host, start: s.failSince, end: null });
      if (h.incidents.length > MAX_INCIDENTS) h.incidents.splice(0, h.incidents.length - MAX_INCIDENTS);
      s.open = true;
    }
  }
  return true;
}

function findOpen(h, checker, group, host) {
  for (let i = h.incidents.length - 1; i >= 0; i--) {
    const x = h.incidents[i];
    if (x.end === null && x.checker === checker && x.group === group && x.host === host) return x;
  }
  return null;
}

// Доля удачных проверок и средняя задержка за последние `sec` секунд.
export function uptime(h, checker, group, host, sec, now = Date.now() / 1000) {
  const s = h.series[seriesKey(checker, group, host)];
  if (!s) return null;
  const from = now - sec;
  let ok = 0, total = 0, lat = 0;
  for (const [hour, [o, t, l]] of Object.entries(s.hours)) {
    if (Number(hour) + HOUR <= from) continue;
    ok += o; total += t; lat += l;
  }
  return total ? { ratio: ok / total, checks: total, avgLatencyMs: ok ? Math.round(lat / ok) : null } : null;
}

// Переименовывает проверку в истории (ряды и сбои). Возвращает true, если было что переносить.
export function renameChecker(h, from, to) {
  let changed = false;
  for (const key of Object.keys(h.series)) {
    if (!key.startsWith(`${from}\n`)) continue;
    const nk = to + key.slice(from.length);
    if (!h.series[nk]) h.series[nk] = h.series[key];
    delete h.series[key];
    changed = true;
  }
  for (const x of h.incidents) if (x.checker === from) { x.checker = to; changed = true; }
  return changed;
}

// Последние проверки: [{ t, ok, latencyMs }], старые первыми.
export function recent(h, checker, group, host) {
  const s = h.series[seriesKey(checker, group, host)];
  return (s?.recent || []).map(([t, ok, latencyMs]) => ({ t, ok: !!ok, latencyMs }));
}

// По часам за последние `count` часов, старые первыми: { t, ok, total, avgLatencyMs } или { t, total: 0 }.
export function hourly(h, checker, group, host, count = 24, now = Date.now() / 1000) {
  const s = h.series[seriesKey(checker, group, host)];
  const cur = Math.floor(now / HOUR) * HOUR;
  const out = [];
  for (let i = count - 1; i >= 0; i--) {
    const t = cur - i * HOUR;
    const b = s?.hours[t];
    out.push(b ? { t, ok: b[0], total: b[1], avgLatencyMs: b[0] ? Math.round(b[2] / b[0]) : null } : { t, ok: 0, total: 0, avgLatencyMs: null });
  }
  return out;
}

// Время последней неудачной проверки (null — не было).
export function lastFail(h, checker, group, host) {
  return h.series[seriesKey(checker, group, host)]?.lastFail || null;
}

// С какого времени идёт текущий сбой (null — сбоя нет).
export function openSince(h, checker, group, host) {
  const s = h.series[seriesKey(checker, group, host)];
  return s?.open ? s.failSince : null;
}

// Убирает старое. Возвращает true, если что-то удалено.
export function prune(h, now = Date.now() / 1000) {
  const limit = now - KEEP_DAYS * 86400;
  let changed = false;
  for (const [key, s] of Object.entries(h.series)) {
    for (const hour of Object.keys(s.hours)) {
      if (Number(hour) + HOUR <= limit) { delete s.hours[hour]; changed = true; }
    }
    if (!Object.keys(s.hours).length && !s.open) { delete h.series[key]; changed = true; }
  }
  const before = h.incidents.length;
  h.incidents = h.incidents.filter((x) => x.end === null || x.end > limit);
  return changed || h.incidents.length !== before;
}

// Чтение с проверкой формата: битый файл не должен ронять панель.
export function parseHistory(text) {
  try {
    const h = JSON.parse(text);
    if (h?.v !== 1 || typeof h.series !== 'object' || !Array.isArray(h.incidents)) return emptyHistory();
    return h;
  } catch {
    return emptyHistory();
  }
}
