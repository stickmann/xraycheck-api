// Панель для xray-checker: выбор подключений и мостов, сводка проверок «подключение × мост».
// Без зависимостей, только Node.js 22.
import http from 'node:http';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import dns from 'node:dns/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const env = process.env;
const CHECKER_LABELS = { status: 'Доступность', download: 'Скачивание', ip: 'Смена IP' };

export const config = {
  port: Number(env.PORT || 8080),
  host: env.HOST || '0.0.0.0',
  dataDir: env.DATA_DIR || '/data',
  subscriptionUrl: env.SUBSCRIPTION_URL || '',
  // Remnawave отдаёт JSON-конфиги с балансировщиками только «приложениям» с HWID.
  // По умолчанию — те же заголовки, что шлёт xray-checker с SUBSCRIPTION_JSON_FORMAT.
  subscriptionUserAgent: env.SUBSCRIPTION_USER_AGENT || 'Happ/1.0',
  subscriptionHwid: env.SUBSCRIPTION_HWID || '0JLQq9Ca0JvQrtCn0Jgg0JHQm9Cp0KLQrCBIV0lE',
  subscriptionRefresh: Number(env.SUBSCRIPTION_REFRESH || 600),
  checkers: parseCheckers(env.CHECKERS || ''),
  checkerUser: env.CHECKER_USER || 'admin',
  checkerPass: env.CHECKER_PASS || '',
  webUser: env.WEB_USER || 'admin',
  webPass: env.WEB_PASSWORD || '',
  bridgeNames: parseMap(env.BRIDGE_NAMES || ''),
  selfBridges: new Set((env.SELF_BRIDGES || '').split(',').map((s) => s.trim()).filter(Boolean)),
  serverIp: env.SERVER_IP || '',
  ipCheckUrl: env.IP_CHECK_URL || 'https://api.ipify.org',
};

// CHECKERS=status=http://checker-status:2112,download=http://checker-download:2112
export function parseCheckers(s) {
  return [...parseMap(s)].map(([id, url]) => ({ id, label: CHECKER_LABELS[id] || id, url: url.replace(/\/+$/, '') }));
}

// "a=1,b=2" → Map
export function parseMap(s) {
  const m = new Map();
  for (const part of s.split(',')) {
    const i = part.indexOf('=');
    if (i > 0) m.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return m;
}

// ---------- подписка ----------

const PROXY_PROTOCOLS = new Set(['vless', 'vmess', 'trojan', 'shadowsocks', 'hysteria', 'hysteria2', 'socks', 'http', 'wireguard']);

function outboundAddress(o) {
  const s = o.settings || {};
  const srv = s.vnext?.[0] || s.servers?.[0] || s.peers?.[0] || s;
  let host = srv.address || '';
  let port = srv.port || '';
  if (!host && srv.endpoint) [host, port] = String(srv.endpoint).split(/:(?=\d+$)/);
  return { host: String(host), port: String(port || '') };
}

// Подписка Remnawave в JSON: массив конфигов Xray, у каждого remarks и outbounds.
// Группа = конфиг (страна или отдельное подключение), участники = прокси-outbound'ы (мосты).
export function parseSubscription(text) {
  let data;
  try { data = JSON.parse(text); } catch {
    throw new Error(`панель вернула не JSON: «${text.trim().slice(0, 60)}…». Включите JSON в настройках подписки Remnawave`);
  }
  if (!Array.isArray(data)) data = [data];
  const groups = [];
  const seen = new Map();
  for (const c of data) {
    const remarks = typeof c.remarks === 'string' ? c.remarks : '';
    const members = [];
    for (const o of c.outbounds || []) {
      if (!PROXY_PROTOCOLS.has(o.protocol)) continue;
      const { host, port } = outboundAddress(o);
      members.push({ tag: o.tag || `${host}:${port}`, host, port, protocol: o.protocol, outbound: o });
    }
    if (!members.length) continue;
    const name = remarks.trim() || members[0].host;
    const count = (seen.get(name) || 0) + 1;
    seen.set(name, count);
    groups.push({ key: count > 1 ? `${name} #${count}` : name, name, remarks, members });
  }
  if (groups.length === 1 && /not supported|no hosts|expired|disabled|limited/i.test(groups[0].name)) {
    throw new Error(`панель вернула заглушку «${groups[0].name}» — проверьте HWID, User-Agent и статус пользователя`);
  }
  return groups;
}

// Мосты — адреса, которые встречаются в балансировщиках (группах из нескольких outbound'ов).
export function bridgesOf(groups) {
  const out = [];
  for (const g of groups) {
    if (g.members.length < 2) continue;
    for (const m of g.members) if (!out.includes(m.host)) out.push(m.host);
  }
  return out;
}

// Имя, под которым xray-checker покажет участника (повторяет nameGroupedProxies).
export function checkerNames(remarks, kept) {
  if (kept.length === 1) return [remarks || kept[0].tag];
  const counts = new Map();
  for (const m of kept) counts.set(m.tag, (counts.get(m.tag) || 0) + 1);
  return kept.map((m) => {
    const node = counts.get(m.tag) > 1 ? `${m.tag} (${m.host}:${m.port})` : m.tag;
    return remarks ? `${remarks} | ${node}` : node;
  });
}

// ---------- состояние ----------

const state = {
  groups: [],
  bridges: [],
  self: new Set(),          // мосты, которые указывают на этот же сервер
  settings: null,
  subscription: { lastFetch: 0, lastSuccess: 0, error: '', fromCache: false },
  expected: new Map(),      // имя в чекере → { group, host }
  writtenCount: 0,
  warning: '',
};

const emptySettings = () => ({ groups: { selected: [], known: [] }, bridges: { selected: [], known: [] }, autoAddNew: true, intervals: {} });
export const MIN_INTERVAL = 60;
export const MAX_INTERVAL = 86400;
const file = (n) => path.join(config.dataDir, n);

async function writeAtomic(name, data) {
  const tmp = file(`.${name}.${process.pid}.tmp`);
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, file(name));
}

async function loadSettings() {
  try {
    const s = JSON.parse(await fs.readFile(file('settings.json'), 'utf8'));
    if (!s.groups || !s.bridges) throw new Error('старый формат');
    const list = (x) => (Array.isArray(x) ? x.filter((v) => typeof v === 'string') : []);
    state.settings = {
      groups: { selected: list(s.groups.selected), known: list(s.groups.known) },
      bridges: { selected: list(s.bridges.selected), known: list(s.bridges.known) },
      autoAddNew: s.autoAddNew !== false,
      intervals: validIntervals(s.intervals),
    };
    return true;
  } catch {
    state.settings = emptySettings();
    return false;
  }
}

// интервал проверок по id чекера; всё лишнее и вне диапазона отбрасываем
export function validIntervals(x) {
  const out = {};
  if (!x || typeof x !== 'object') return out;
  for (const c of config.checkers) {
    const v = Number(x[c.id]);
    if (Number.isInteger(v) && v >= MIN_INTERVAL && v <= MAX_INTERVAL) out[c.id] = v;
  }
  return out;
}

// Файлы для обёртки чекеров (runner/run-checker.sh): она перезапустит чекер с новым интервалом.
async function writeIntervalFiles() {
  for (const [id, v] of Object.entries(state.settings.intervals)) {
    const name = `checker-${id}.env`;
    const text = `PROXY_CHECK_INTERVAL=${v}\n`;
    const old = await fs.readFile(file(name), 'utf8').catch(() => '');
    if (old !== text) await writeAtomic(name, text);
  }
}

const saveSettings = () => writeAtomic('settings.json', JSON.stringify(state.settings, null, 2));

// Какие участники группы проверяются: одиночное подключение — всегда, мост — если выбран.
function keptMembers(g, bridgeSel) {
  return g.members.length < 2 ? g.members : g.members.filter((m) => bridgeSel.has(m.host));
}

// Файл, который читают чекеры: выбранные группы, в них только выбранные мосты.
async function writeCheckerFile() {
  const groupSel = new Set(state.settings.groups.selected);
  const bridgeSel = new Set(state.settings.bridges.selected);
  const out = [];
  const expected = new Map();
  for (const g of state.groups) {
    if (!groupSel.has(g.key)) continue;
    const kept = keptMembers(g, bridgeSel);
    if (!kept.length) continue;
    out.push({ remarks: g.remarks, outbounds: kept.map((m) => m.outbound) });
    checkerNames(g.remarks, kept).forEach((n, i) => expected.set(n, { group: g.key, host: kept[i].host }));
  }
  if (!out.length) {
    // пустой файл уронит чекер, поэтому оставляем прежний
    state.warning = state.groups.length
      ? 'По выбранным настройкам проверять нечего — чекеры проверяют прежний список.'
      : 'Подписка пуста или не загрузилась — чекеры проверяют прежний список.';
    return;
  }
  state.warning = '';
  await writeAtomic('nodes.json', JSON.stringify(out));
  state.expected = expected;
  state.writtenCount = expected.size;
}

async function fetchSubscription() {
  const res = await fetch(config.subscriptionUrl, {
    headers: {
      'User-Agent': config.subscriptionUserAgent,
      Accept: 'application/json, */*',
      'X-Hwid': config.subscriptionHwid,
      'X-Device-OS': 'CheckerOS',
      'X-Device-Model': 'Xray-Checker Pro Max',
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

// Мост «самопроверка»: его адрес — этот же сервер.
async function detectSelf() {
  const self = new Set([...state.bridges].filter((h) => config.selfBridges.has(h)));
  let ip = config.serverIp;
  if (!ip) {
    try {
      ip = (await (await fetch(config.ipCheckUrl, { signal: AbortSignal.timeout(8000) })).text()).trim();
    } catch { /* без IP определяем только по SELF_BRIDGES */ }
  }
  if (ip) {
    await Promise.all(state.bridges.map(async (h) => {
      try {
        const addrs = await dns.lookup(h, { all: true });
        if (addrs.some((a) => a.address === ip)) self.add(h);
      } catch { /* не резолвится — не помечаем */ }
    }));
  }
  state.self = self;
}

function mergeNew(kind, keys) {
  const s = state.settings[kind];
  const known = new Set(s.known);
  let changed = false;
  for (const k of keys) {
    if (known.has(k)) continue;
    s.known.push(k);
    if (state.settings.autoAddNew) s.selected.push(k);
    changed = true;
  }
  return changed;
}

let refreshing = null;
export function refreshSubscription() {
  refreshing ??= (async () => {
    state.subscription.lastFetch = Date.now();
    try {
      const body = await fetchSubscription();
      const groups = parseSubscription(body);
      if (!groups.length) throw new Error('в подписке нет ни одного подключения');
      await writeAtomic('subscription.json', body);
      state.subscription = { ...state.subscription, lastSuccess: Date.now(), error: '', fromCache: false };
      state.groups = groups;
    } catch (e) {
      state.subscription.error = `Не удалось загрузить подписку: ${e.message}`;
      if (!state.groups.length) {
        try {
          state.groups = parseSubscription(await fs.readFile(file('subscription.json'), 'utf8'));
          state.subscription.fromCache = state.groups.length > 0;
        } catch { /* кэша нет */ }
      }
    }
    state.bridges = bridgesOf(state.groups);
    const a = mergeNew('groups', state.groups.map((g) => g.key));
    const b = mergeNew('bridges', state.bridges);
    if (a || b) await saveSettings();
    await writeCheckerFile();
    await detectSelf();
  })().finally(() => { refreshing = null; });
  return refreshing;
}

// ---------- результаты чекеров ----------

async function checkerGet(c, p) {
  const auth = Buffer.from(`${config.checkerUser}:${config.checkerPass}`).toString('base64');
  const res = await fetch(c.url + p, { headers: { Authorization: `Basic ${auth}` }, signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  if (j.success === false) throw new Error(j.error || 'ошибка API');
  return j.data;
}

async function readChecker(c) {
  try {
    // интервал читаем каждый раз: после смены в настройках чекер перезапускается
    const [proxies, cfg] = await Promise.all([
      checkerGet(c, '/api/v1/proxies'),
      checkerGet(c, '/api/v1/config').catch(() => null),
    ]);
    return { ok: true, proxies: proxies || [], config: cfg };
  } catch (e) {
    return { ok: false, error: e.message, proxies: [] };
  }
}

export async function buildState() {
  const results = await Promise.all(config.checkers.map(readChecker));
  const groupSel = new Set(state.settings.groups.selected);
  const bridgeSel = new Set(state.settings.bridges.selected);

  // результат по (группа, мост, чекер)
  const trimmed = new Map([...state.expected].map(([n, v]) => [n.trim(), v]));
  const res = new Map();
  results.forEach((r, i) => {
    for (const p of r.proxies) {
      const where = state.expected.get(p.name) || trimmed.get((p.name || '').trim());
      if (!where) continue;
      const k = `${where.group}\n${where.host}`;
      if (!res.has(k)) res.set(k, {});
      res.get(k)[config.checkers[i].id] = { online: !!p.online, latencyMs: p.latencyMs || 0, lastCheck: p.lastCheck || 0 };
    }
  });

  const groups = state.groups.map((g) => {
    const selected = groupSel.has(g.key);
    const kept = new Set(keptMembers(g, bridgeSel).map((m) => m.host));
    return {
      key: g.key,
      name: g.name,
      standalone: g.members.length < 2,
      selected,
      members: g.members.map((m) => ({
        host: m.host,
        port: m.port,
        tag: m.tag,
        checked: selected && kept.has(m.host),
        results: res.get(`${g.key}\n${m.host}`) || {},
      })),
    };
  });

  return {
    groups,
    bridges: state.bridges.map((h) => ({
      host: h,
      label: config.bridgeNames.get(h) || h,
      self: state.self.has(h),
      selected: bridgeSel.has(h),
    })),
    checkers: config.checkers.map((c, i) => ({
      id: c.id, label: c.label, ok: results[i].ok, error: results[i].error || '',
      interval: results[i].config?.checkInterval || null,
      configured: state.settings.intervals[c.id] || null,
    })),
    limits: { minInterval: MIN_INTERVAL, maxInterval: MAX_INTERVAL },
    settings: { autoAddNew: state.settings.autoAddNew },
    subscription: state.subscription,
    writtenCount: state.writtenCount,
    warning: state.warning,
    now: Date.now(),
  };
}

// ---------- HTTP ----------

function safeEqual(a, b) {
  const x = crypto.createHash('sha256').update(a).digest();
  const y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
}

function authorized(req) {
  if (!config.webPass) return true;
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const [u, ...rest] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':');
  const okUser = safeEqual(u, config.webUser);
  const okPass = safeEqual(rest.join(':'), config.webPass);
  return okUser && okPass;
}

function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:",
  });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const ch of req) {
    size += ch.length;
    if (size > 256 * 1024) throw new Error('слишком большой запрос');
    chunks.push(ch);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

const publicDir = path.join(path.dirname(new URL(import.meta.url).pathname), 'public');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const staticCache = Object.fromEntries(Object.entries(STATIC).map(([k, [f, t]]) => [k, [readFileSync(path.join(publicDir, f)), t]]));

// узлы, которых сейчас нет в подписке, сохраняем как были
function applySelection(kind, wanted, valid) {
  const absent = state.settings[kind].selected.filter((k) => !valid.has(k));
  state.settings[kind].selected = [...new Set([...wanted.filter((k) => typeof k === 'string' && valid.has(k)), ...absent])];
}

export const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/healthz') {
      // чекеры стартуют только когда файл с узлами готов
      try { await fs.access(file('nodes.json')); return send(res, 200, 'ok', 'text/plain'); }
      catch { return send(res, 503, 'nodes.json ещё не создан', 'text/plain; charset=utf-8'); }
    }
    if (!authorized(req)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="xraycheck", charset="UTF-8"' });
      return res.end('Unauthorized');
    }
    if (req.method === 'GET' && STATIC[url.pathname]) {
      const [body, type] = staticCache[url.pathname];
      return send(res, 200, body, type);
    }
    if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, await buildState());
    if (req.method === 'POST' && url.pathname === '/api/settings') {
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return send(res, 415, { error: 'нужен JSON' });
      const body = await readJson(req);
      if (!Array.isArray(body.groups) || !Array.isArray(body.bridges)) return send(res, 400, { error: 'groups и bridges должны быть списками' });
      const groupSel = new Set(body.groups);
      const bridgeSel = new Set(body.bridges);
      const checkedAny = state.groups.some((g) => groupSel.has(g.key) && keptMembers(g, bridgeSel).length);
      if (!checkedAny) return send(res, 400, { error: 'Выберите хотя бы одно подключение и мост, иначе проверять нечего' });
      // всё проверяем до того, как что-то менять
      let iv = null;
      if (body.intervals !== undefined) {
        iv = validIntervals(body.intervals);
        if (Object.keys(iv).length !== Object.keys(body.intervals || {}).length) {
          return send(res, 400, { error: `Интервал проверок — от ${MIN_INTERVAL / 60} мин до ${MAX_INTERVAL / 3600} ч` });
        }
      }
      applySelection('groups', body.groups, new Set(state.groups.map((g) => g.key)));
      applySelection('bridges', body.bridges, new Set(state.bridges));
      if (typeof body.autoAddNew === 'boolean') state.settings.autoAddNew = body.autoAddNew;
      if (iv) state.settings.intervals = { ...state.settings.intervals, ...iv };
      await saveSettings();
      await writeCheckerFile();
      await writeIntervalFiles();
      return send(res, 200, await buildState());
    }
    if (req.method === 'POST' && url.pathname === '/api/refresh') {
      await refreshSubscription();
      return send(res, 200, await buildState());
    }
    return send(res, 404, { error: 'не найдено' });
  } catch (e) {
    console.error(e);
    return send(res, 500, { error: e.message });
  }
});

export async function start() {
  if (!config.subscriptionUrl) throw new Error('SUBSCRIPTION_URL не задан');
  if (!config.checkers.length) console.warn('CHECKERS не задан: результаты проверок показываться не будут');
  if (!config.webPass) console.warn('WEB_PASSWORD не задан: панель открыта без пароля');
  await fs.mkdir(config.dataDir, { recursive: true });
  const hadSettings = await loadSettings();
  await writeIntervalFiles();
  await refreshSubscription();
  if (!hadSettings) console.log('Первый запуск: выбраны все подключения и мосты');
  console.log(`Подключений: ${state.groups.length}, мостов: ${state.bridges.length}, отдано чекерам: ${state.writtenCount}`);
  if (state.self.size) console.log(`Самопроверка (этот же сервер): ${[...state.self].join(', ')}`);
  if (state.subscription.error) console.error(state.subscription.error);
  setInterval(() => refreshSubscription().catch(console.error), config.subscriptionRefresh * 1000).unref();
  server.listen(config.port, config.host, () => console.log(`Панель слушает ${config.host}:${config.port}`));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  start().catch((e) => { console.error(e.message); process.exit(1); });
}
