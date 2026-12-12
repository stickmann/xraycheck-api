// Панель для xray-checker: выбор узлов и сводка результатов проверок.
// Без зависимостей, только Node.js 22.
import http from 'node:http';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const env = process.env;
const CHECKER_LABELS = { status: 'Доступность', download: 'Скачивание', ip: 'Смена IP' };

export const config = {
  port: Number(env.PORT || 8080),
  host: env.HOST || '0.0.0.0',
  dataDir: env.DATA_DIR || '/data',
  subscriptionUrl: env.SUBSCRIPTION_URL || '',
  subscriptionUserAgent: env.SUBSCRIPTION_USER_AGENT || 'Xray-Checker',
  subscriptionRefresh: Number(env.SUBSCRIPTION_REFRESH || 600),
  checkers: parseCheckers(env.CHECKERS || ''),
  checkerUser: env.CHECKER_USER || 'admin',
  checkerPass: env.CHECKER_PASS || '',
  webUser: env.WEB_USER || 'admin',
  webPass: env.WEB_PASSWORD || '',
};

// CHECKERS=status=http://checker-status:2112,download=http://checker-download:2112
export function parseCheckers(s) {
  return s.split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
    const i = x.indexOf('=');
    const id = x.slice(0, i).trim();
    return { id, label: CHECKER_LABELS[id] || id, url: x.slice(i + 1).trim().replace(/\/+$/, '') };
  });
}

// ---------- подписка ----------

const LINK_RE = /^(vless|vmess|trojan|ss|hysteria2|hy2|tuic|wg|socks|socks5h?|http|https):\/\//i;

function b64decode(s) {
  s = s.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(s + '='.repeat((4 - (s.length % 4)) % 4), 'base64').toString('utf8');
}

export function parseSubscription(body) {
  let text = body.trim();
  if (!text.split(/\r?\n/).some((l) => LINK_RE.test(l.trim()))) {
    try { text = b64decode(text); } catch { return []; }
  }
  const nodes = [];
  const seen = new Map();
  for (const raw of text.split(/\r?\n/)) {
    const link = raw.trim();
    if (!LINK_RE.test(link)) continue;
    const n = describeLink(link);
    // одинаковые имена различаем, чтобы настройки не путались
    const count = (seen.get(n.name) || 0) + 1;
    seen.set(n.name, count);
    n.key = count > 1 ? `${n.name} #${count}` : n.name;
    nodes.push(n);
  }
  return nodes;
}

function describeLink(link) {
  const protocol = link.slice(0, link.indexOf(':')).toLowerCase();
  let name = '', host = '', port = '';
  try {
    if (protocol === 'vmess') {
      const j = JSON.parse(b64decode(link.slice(8).split('#')[0]));
      name = j.ps || ''; host = j.add || ''; port = String(j.port || '');
    } else {
      const u = new URL(link);
      name = decodeURIComponent(u.hash.slice(1));
      host = u.hostname; port = u.port;
    }
  } catch { /* необычная ссылка: оставим что есть */ }
  return { name: name.trim() || `${protocol}://${host}:${port}`, protocol, host, port, link };
}

// ---------- состояние ----------

const state = {
  nodes: [],            // узлы из последней подписки
  settings: { selected: [], known: [], autoAddNew: true },
  subscription: { lastFetch: 0, lastSuccess: 0, error: '', fromCache: false },
  writtenCount: 0,
  warning: '',
};

const file = (n) => path.join(config.dataDir, n);

async function writeAtomic(name, data) {
  const tmp = file(`.${name}.${process.pid}.tmp`);
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, file(name));
}

async function loadSettings() {
  try {
    const s = JSON.parse(await fs.readFile(file('settings.json'), 'utf8'));
    state.settings = {
      selected: Array.isArray(s.selected) ? s.selected : [],
      known: Array.isArray(s.known) ? s.known : [],
      autoAddNew: s.autoAddNew !== false,
    };
    return true;
  } catch { return false; }
}

const saveSettings = () => writeAtomic('settings.json', JSON.stringify(state.settings, null, 2));

// Файл, который читают чекеры: только отмеченные узлы.
async function writeNodesFile() {
  const selected = new Set(state.settings.selected);
  const links = state.nodes.filter((n) => selected.has(n.key)).map((n) => n.link);
  if (links.length === 0) {
    // пустой файл уронит чекер, поэтому оставляем прежний
    state.warning = state.nodes.length
      ? 'Ни один выбранный узел не найден в подписке — чекеры проверяют прежний список.'
      : 'Подписка пуста или не загрузилась — чекеры проверяют прежний список.';
    return;
  }
  state.warning = '';
  await writeAtomic('nodes.txt', links.join('\n') + '\n');
  state.writtenCount = links.length;
}

async function fetchSubscription() {
  const res = await fetch(config.subscriptionUrl, {
    headers: { 'User-Agent': config.subscriptionUserAgent, Accept: '*/*' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

let refreshing = null;
export function refreshSubscription() {
  refreshing ??= (async () => {
    state.subscription.lastFetch = Date.now();
    let body;
    try {
      body = await fetchSubscription();
      const nodes = parseSubscription(body);
      if (!nodes.length) throw new Error('в ответе нет ни одной ссылки на узел');
      await writeAtomic('subscription.txt', body);
      state.subscription = { ...state.subscription, lastSuccess: Date.now(), error: '', fromCache: false };
      state.nodes = nodes;
    } catch (e) {
      state.subscription.error = `Не удалось загрузить подписку: ${e.message}`;
      if (!state.nodes.length) {
        try {
          state.nodes = parseSubscription(await fs.readFile(file('subscription.txt'), 'utf8'));
          state.subscription.fromCache = state.nodes.length > 0;
        } catch { /* кэша нет */ }
      }
    }
    // новые узлы
    const known = new Set(state.settings.known);
    let changed = false;
    for (const n of state.nodes) {
      if (known.has(n.key)) continue;
      known.add(n.key);
      state.settings.known.push(n.key);
      if (state.settings.autoAddNew) state.settings.selected.push(n.key);
      changed = true;
    }
    if (changed) await saveSettings();
    await writeNodesFile();
  })().finally(() => { refreshing = null; });
  return refreshing;
}

// ---------- результаты чекеров ----------

async function checkerGet(c, p) {
  const auth = Buffer.from(`${config.checkerUser}:${config.checkerPass}`).toString('base64');
  const res = await fetch(c.url + p, {
    headers: { Authorization: `Basic ${auth}` },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  if (j.success === false) throw new Error(j.error || 'ошибка API');
  return j.data;
}

const checkerConfigCache = new Map();
async function readChecker(c) {
  try {
    const proxies = await checkerGet(c, '/api/v1/proxies');
    let cfg = checkerConfigCache.get(c.id);
    if (!cfg) {
      cfg = await checkerGet(c, '/api/v1/config').catch(() => null);
      if (cfg) checkerConfigCache.set(c.id, cfg);
    }
    return { ok: true, proxies: proxies || [], config: cfg };
  } catch (e) {
    return { ok: false, error: e.message, proxies: [] };
  }
}

export async function buildState() {
  const results = await Promise.all(config.checkers.map(readChecker));
  const selected = new Set(state.settings.selected);
  // имя в чекере = имя из ссылки; одинаковые имена сопоставляем по порядку
  const byChecker = results.map((r) => {
    const m = new Map();
    for (const p of r.proxies) {
      const k = (p.name || '').trim();
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(p);
    }
    return m;
  });
  const taken = results.map(() => new Map());
  const nodes = state.nodes.map((n) => {
    const res = {};
    if (selected.has(n.key)) {
      config.checkers.forEach((c, i) => {
        const list = byChecker[i].get(n.name) || [];
        const idx = taken[i].get(n.name) || 0;
        taken[i].set(n.name, idx + 1);
        const p = list[idx];
        res[c.id] = p
          ? { online: !!p.online, latencyMs: p.latencyMs || 0, lastCheck: p.lastCheck || 0 }
          : null;
      });
    }
    return { key: n.key, name: n.name, host: n.host, port: n.port, protocol: n.protocol, selected: selected.has(n.key), results: res };
  });
  return {
    nodes,
    checkers: config.checkers.map((c, i) => ({
      id: c.id, label: c.label, ok: results[i].ok, error: results[i].error || '',
      interval: results[i].config?.checkInterval || null,
      total: results[i].proxies.length,
      online: results[i].proxies.filter((p) => p.online).length,
    })),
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
  return safeEqual(u, config.webUser) & safeEqual(rest.join(':'), config.webPass);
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

export const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/healthz') {
      // чекеры стартуют только когда файл с узлами готов
      try { await fs.access(file('nodes.txt')); return send(res, 200, 'ok', 'text/plain'); }
      catch { return send(res, 503, 'nodes.txt ещё не создан', 'text/plain; charset=utf-8'); }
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
      const valid = new Set(state.nodes.map((n) => n.key));
      if (!Array.isArray(body.selected)) return send(res, 400, { error: 'selected должен быть списком' });
      const chosen = body.selected.filter((k) => typeof k === 'string' && valid.has(k));
      if (!chosen.length) return send(res, 400, { error: 'Выберите хотя бы один узел' });
      // узлы, которых сейчас нет в подписке, сохраняем как были
      const absent = state.settings.selected.filter((k) => !valid.has(k));
      state.settings.selected = [...new Set([...chosen, ...absent])];
      if (typeof body.autoAddNew === 'boolean') state.settings.autoAddNew = body.autoAddNew;
      await saveSettings();
      await writeNodesFile();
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
  await refreshSubscription();
  if (!hadSettings) console.log(`Первый запуск: выбраны все узлы (${state.nodes.length})`);
  console.log(`Узлов в подписке: ${state.nodes.length}, отдано чекерам: ${state.writtenCount}`);
  if (state.subscription.error) console.error(state.subscription.error);
  setInterval(() => refreshSubscription().catch(console.error), config.subscriptionRefresh * 1000).unref();
  server.listen(config.port, config.host, () => console.log(`Панель слушает ${config.host}:${config.port}`));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  start().catch((e) => { console.error(e.message); process.exit(1); });
}
