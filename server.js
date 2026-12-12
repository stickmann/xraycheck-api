// Панель для xray-checker: выбор подключений и мостов, сводка проверок «подключение × мост».
// Без зависимостей, только Node.js 22.
import http from 'node:http';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import dns from 'node:dns/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import * as hist from './history.js';
import { createGuard, clientIp } from './guard.js';

const env = process.env;
const CHECKER_LABELS = { status: 'Доступность', download: 'Скачивание', ip: 'Смена IP' };

export const config = {
  port: Number(env.PORT || 8080),
  host: env.HOST || '0.0.0.0',
  dataDir: env.DATA_DIR || '/data',
  // ссылка на подписку задаётся на сайте; переменная нужна только для первого запуска
  initialSubscriptionUrl: env.SUBSCRIPTION_URL || '',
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
  loginMaxFails: Math.max(1, Number(env.LOGIN_MAX_FAILS || 3)),
  loginBanMinutes: Math.max(1, Number(env.LOGIN_BAN_MINUTES || 120)),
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
  lastKnown: new Map(),     // последний результат по (чекер, подключение, мост)
  history: hist.emptyHistory(),
  historyDirty: false,
};

const emptySettings = () => ({ subscriptionUrl: '', groups: { selected: [], known: [] }, bridges: { selected: [], known: [] }, autoAddNew: true, checkers: {} });

// Ссылка на подписку: только http(s), без пробелов.
export function validateSubscriptionUrl(v) {
  if (typeof v !== 'string' || !v.trim()) return { error: 'Вставьте ссылку на подписку' };
  const s = v.trim();
  let u;
  try { u = new URL(s); } catch { return { error: 'Это не ссылка' }; }
  if (!/^https?:$/.test(u.protocol) || /\s/.test(s) || s.length > 500) return { error: 'Ссылка должна начинаться с http:// или https://' };
  return { value: s };
}

// В ответах сайта ссылка не показывается целиком: в ней ключ доступа к VPN.
export function maskUrl(s) {
  if (!s) return '';
  try {
    const u = new URL(s);
    const parts = u.pathname.split('/');
    const last = parts.pop() || '';
    const hidden = last.length > 8 ? `${last.slice(0, 4)}…${last.slice(-4)}` : '…';
    return `${u.protocol}//${u.host}${parts.join('/')}/${hidden}`;
  } catch {
    return '…';
  }
}

// Настройки чекеров по умолчанию (совпадают с docker-compose.yml).
// Проверка скачиванием: чекер качает DOWNLOAD_BYTES, таймаут считается из минимальной скорости.
export const DOWNLOAD_BYTES = 1000000;
// Медленно (жёлтый): ответ дольше секунды. Для скачивания чекер отдаёт время до первого байта.
export const SLOW_MS = 1000;
export const CHECKER_DEFAULTS = {
  status: { enabled: true, interval: 120, timeout: 15, urls: ['http://cp.cloudflare.com/generate_204'] },
  download: { enabled: true, interval: 1800, minSpeed: 0.5 },
};
export const LIMITS = {
  interval: [60, 86400],
  timeout: [3, 60],
  minSpeed: [0.1, 100],
  urls: 4, // адресов доступности: каждый — отдельный процесс xray-checker
};

// Короткие подписи известных адресов; для остальных — имя сайта.
const URL_LABELS = {
  'http://cp.cloudflare.com/generate_204': 'Cloudflare',
  'http://www.gstatic.com/generate_204': 'Google',
  'https://www.youtube.com/generate_204': 'YouTube',
  'https://www.instagram.com/robots.txt': 'Instagram',
};
export function urlLabel(u) {
  if (URL_LABELS[u]) return URL_LABELS[u];
  try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; }
}

function checkUrl(v) {
  let u;
  try { u = new URL(v); } catch { return 'Адрес для проверки — неверная ссылка'; }
  if (typeof v !== 'string' || !/^https?:$/.test(u.protocol) || v.length > 300 || /\s/.test(v)) return 'Адрес для проверки должен начинаться с http:// или https://';
  return '';
}

export function checkerSettings(id) {
  return { enabled: true, interval: 300, timeout: 15, ...CHECKER_DEFAULTS[id], ...state.settings?.checkers[id] };
}

// Что проверяется на самом деле: у доступности — по процессу чекера на каждый адрес,
// процесс i слушает порт контейнера + i (так их запускает runner/run-checker.sh).
// id проверки адреса — «status:адрес», чтобы история не путалась при смене порядка адресов.
export function probes() {
  const out = [];
  for (const c of config.checkers) {
    const s = checkerSettings(c.id);
    if (c.id === 'status') {
      s.urls.forEach((u, i) => out.push({ id: `status:${u}`, base: c.id, label: urlLabel(u), target: u, endpoint: shiftPort(c.url, i), enabled: s.enabled }));
    } else {
      out.push({ id: c.id, base: c.id, label: c.label, endpoint: c.url, enabled: s.enabled });
    }
  }
  return out;
}

function shiftPort(url, i) {
  if (!i) return url;
  const u = new URL(url);
  u.port = String(Number(u.port || (u.protocol === 'https:' ? 443 : 80)) + i);
  return u.toString().replace(/\/+$/, '');
}

// сколько секунд дать на скачивание DOWNLOAD_BYTES при скорости minSpeed Мбит/с (+3 с на соединение)
export const downloadTimeout = (minSpeed) => Math.ceil((DOWNLOAD_BYTES * 8) / (minSpeed * 1e6)) + 3;

// Проверяет изменения настроек чекеров; возвращает { value } или { error }.
export function validateCheckers(patch) {
  if (patch === undefined) return { value: null };
  if (!patch || typeof patch !== 'object') return { error: 'checkers должен быть объектом' };
  const out = {};
  const inRange = (v, [a, b]) => typeof v === 'number' && Number.isFinite(v) && v >= a && v <= b;
  for (let [id, p] of Object.entries(patch)) {
    if (!config.checkers.some((c) => c.id === id)) return { error: `нет чекера ${id}` };
    if (!p || typeof p !== 'object') return { error: `настройки ${id} должны быть объектом` };
    const o = {};
    if ('enabled' in p) {
      if (typeof p.enabled !== 'boolean') return { error: 'enabled — да или нет' };
      o.enabled = p.enabled;
    }
    if ('interval' in p) {
      if (!Number.isInteger(p.interval) || !inRange(p.interval, LIMITS.interval)) return { error: 'Частота проверок — от 1 минуты до суток' };
      o.interval = p.interval;
    }
    if ('timeout' in p) {
      if (!Number.isInteger(p.timeout) || !inRange(p.timeout, LIMITS.timeout)) return { error: 'Таймаут — от 3 до 60 секунд' };
      o.timeout = p.timeout;
    }
    if ('minSpeed' in p) {
      if (!inRange(p.minSpeed, LIMITS.minSpeed)) return { error: 'Минимальная скорость — от 0,1 до 100 Мбит/с' };
      o.minSpeed = p.minSpeed;
    }
    // прежний формат: один адрес
    if ('url' in p && !('urls' in p)) p = { ...p, urls: [p.url] };
    if ('urls' in p) {
      if (!Array.isArray(p.urls) || !p.urls.length) return { error: 'Нужен хотя бы один адрес для проверки' };
      if (p.urls.length > LIMITS.urls) return { error: `Адресов для проверки — не больше ${LIMITS.urls}` };
      for (const u of p.urls) {
        const err = checkUrl(u);
        if (err) return { error: err };
      }
      if (new Set(p.urls).size !== p.urls.length) return { error: 'Один и тот же адрес указан дважды' };
      o.urls = [...p.urls];
    }
    out[id] = o;
  }
  return { value: out };
}

// Строки для обёртки чекера (runner/run-checker.sh).
function checkerEnv(id) {
  const c = checkerSettings(id);
  const lines = [`ENABLED=${c.enabled ? 1 : 0}`, `PROXY_CHECK_INTERVAL=${c.interval}`];
  if (id === 'download') {
    const t = downloadTimeout(c.minSpeed);
    lines.push(`PROXY_DOWNLOAD_MIN_SIZE=${DOWNLOAD_BYTES}`, `PROXY_DOWNLOAD_TIMEOUT=${t}`, `PROXY_TIMEOUT=${t}`);
  } else {
    lines.push(`PROXY_TIMEOUT=${c.timeout}`);
    // по процессу чекера на каждый адрес
    (c.urls || []).forEach((u, i) => lines.push(`URL_${i + 1}=${u}`));
  }
  if (c.runAt) lines.push(`RUN=${c.runAt}`);
  return lines.join('\n') + '\n';
}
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
      subscriptionUrl: validateSubscriptionUrl(s.subscriptionUrl).value || '',
      groups: { selected: list(s.groups.selected), known: list(s.groups.known) },
      bridges: { selected: list(s.bridges.selected), known: list(s.bridges.known) },
      autoAddNew: s.autoAddNew !== false,
      checkers: loadCheckerSettings(s),
    };
    return true;
  } catch {
    state.settings = emptySettings();
    return false;
  }
}

function loadCheckerSettings(s) {
  const raw = { ...(s.checkers || {}) };
  // прошлая версия хранила только интервалы
  for (const [id, v] of Object.entries(s.intervals || {})) raw[id] = { interval: v, ...raw[id] };
  const runAt = Object.fromEntries(Object.entries(raw).map(([id, v]) => [id, v?.runAt]));
  for (const v of Object.values(raw)) if (v) delete v.runAt;
  const { value } = validateCheckers(Object.fromEntries(Object.entries(raw).filter(([id]) => config.checkers.some((c) => c.id === id))));
  const out = value || {};
  for (const [id, t] of Object.entries(runAt)) if (out[id] && Number.isInteger(t)) out[id].runAt = t;
  return out;
}

// Файлы для обёртки чекеров: при изменении она перезапускает чекер с новыми настройками.
async function writeCheckerEnvFiles() {
  for (const c of config.checkers) {
    const name = `checker-${c.id}.env`;
    const text = checkerEnv(c.id);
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

async function fetchSubscription(url) {
  const res = await fetch(url, {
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
      if (!state.settings.subscriptionUrl) throw new Error('ссылка не задана — вставьте её в настройках');
      const body = await fetchSubscription(state.settings.subscriptionUrl);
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

async function checkerGet(endpoint, p) {
  const auth = Buffer.from(`${config.checkerUser}:${config.checkerPass}`).toString('base64');
  const res = await fetch(endpoint + p, { headers: { Authorization: `Basic ${auth}` }, signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  if (j.success === false) throw new Error(j.error || 'ошибка API');
  return j.data;
}

async function readChecker(c) {
  if (!c.enabled) return { ok: false, disabled: true, proxies: [] };
  try {
    // интервал читаем каждый раз: после смены в настройках чекер перезапускается
    const [proxies, cfg] = await Promise.all([
      checkerGet(c.endpoint, '/api/v1/proxies'),
      checkerGet(c.endpoint, '/api/v1/config').catch(() => null),
    ]);
    return { ok: true, proxies: proxies || [], config: cfg };
  } catch (e) {
    return { ok: false, error: e.message, proxies: [] };
  }
}

// Сопоставляет результаты чекеров с (подключение, мост) и пишет их в историю.
function matchResults(list, results) {
  const trimmed = new Map([...state.expected].map(([n, v]) => [n.trim(), v]));
  const res = new Map();
  results.forEach((r, i) => {
    const checker = list[i].id;
    for (const p of r.proxies) {
      const where = state.expected.get(p.name) || trimmed.get((p.name || '').trim());
      if (!where) continue;
      const k = `${where.group}\n${where.host}`;
      const v = { online: !!p.online, latencyMs: p.latencyMs || 0, lastCheck: p.lastCheck || 0 };
      if (v.lastCheck) {
        state.lastKnown.set(`${checker}\n${k}`, v);
        if (hist.record(state.history, { checker, group: where.group, host: where.host, t: v.lastCheck, ok: v.online, latencyMs: v.latencyMs })) {
          state.historyDirty = true;
        }
      }
      if (!res.has(k)) res.set(k, {});
      res.get(k)[checker] = v;
    }
  });
  return res;
}

// Опрос чекеров в фоне, чтобы история копилась, даже когда сайт никто не открывает.
export async function pollCheckers() {
  const list = probes();
  matchResults(list, await Promise.all(list.map(readChecker)));
}

export async function buildState() {
  const list = probes();
  const results = await Promise.all(list.map(readChecker));
  const groupSel = new Set(state.settings.groups.selected);
  const bridgeSel = new Set(state.settings.bridges.selected);

  const res = matchResults(list, results);
  // после перезапуска чекера результатов нет, пока не пройдёт первая проверка:
  // показываем прошлый результат с пометкой «проверяется»
  const withPrevious = (k, r) => {
    const out = { ...r };
    for (const c of list) {
      if (!c.enabled) { delete out[c.id]; continue; }
      if (out[c.id]?.lastCheck) continue;
      const prev = state.lastKnown.get(`${c.id}\n${k}`);
      if (prev) out[c.id] = { ...prev, pending: true };
    }
    return out;
  };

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
        results: withPrevious(`${g.key}\n${m.host}`, res.get(`${g.key}\n${m.host}`) || {}),
        recent: Object.fromEntries(list.filter((c) => c.enabled)
          .map((c) => [c.id, hist.recent(state.history, c.id, g.key, m.host)])),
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
    // проверки, как они видны в таблице: каждый адрес доступности отдельно
    probes: list.filter((c) => c.enabled).map((c) => {
      const r = results[list.indexOf(c)];
      return { id: c.id, base: c.base, label: c.label, target: c.target, ok: r.ok, error: r.error || '', interval: r.config?.checkInterval || null };
    }),
    // чекеры для настроек
    checkers: config.checkers.map((c) => {
      const cs = checkerSettings(c.id);
      const mine = list.map((p, i) => [p, results[i]]).filter(([p]) => p.base === c.id);
      const bad = mine.find(([, r]) => !r.ok && !r.disabled);
      return {
        id: c.id, label: c.label, ok: !bad, error: bad?.[1].error || '',
        interval: mine.find(([, r]) => r.config)?.[1].config.checkInterval || null,
        settings: { enabled: cs.enabled, interval: cs.interval, timeout: cs.timeout, urls: cs.urls, minSpeed: cs.minSpeed },
        downloadTimeout: c.id === 'download' ? downloadTimeout(cs.minSpeed) : undefined,
        runAt: cs.runAt || null,
      };
    }),
    limits: LIMITS,
    downloadBytes: DOWNLOAD_BYTES,
    slowMs: SLOW_MS,
    settings: { autoAddNew: state.settings.autoAddNew },
    subscription: { ...state.subscription, url: maskUrl(state.settings.subscriptionUrl) },
    writtenCount: state.writtenCount,
    warning: state.warning,
    now: Date.now(),
  };
}

// ---------- история ----------

// Подробности для раскрытых строк: доля удачных проверок, по часам за сутки, текущий сбой, сбои за 7 дней.
function buildDetails() {
  const now = Date.now() / 1000;
  const groupSel = new Set(state.settings.groups.selected);
  const bridgeSel = new Set(state.settings.bridges.selected);
  const checkers = probes().filter((c) => c.enabled);
  const since = now - 7 * 86400;
  const groups = state.groups.filter((g) => groupSel.has(g.key)).map((g) => ({
    key: g.key,
    members: keptMembers(g, bridgeSel).map((m) => ({
      host: m.host,
      checks: Object.fromEntries(checkers.map((c) => [c.id, {
        day: hist.uptime(state.history, c.id, g.key, m.host, 86400, now),
        week: hist.uptime(state.history, c.id, g.key, m.host, 7 * 86400, now),
        hours: hist.hourly(state.history, c.id, g.key, m.host, 24, now),
        openSince: hist.openSince(state.history, c.id, g.key, m.host),
        lastFail: hist.lastFail(state.history, c.id, g.key, m.host),
      }])),
    })),
    incidents: state.history.incidents
      .filter((x) => x.group === g.key && (x.end === null || x.end > since) && checkers.some((c) => c.id === x.checker))
      .slice(-50)
      .reverse(),
  }));
  return { groups, failsToOpen: hist.FAILS_TO_OPEN, now: Date.now() };
}

async function loadHistory() {
  state.history = hist.parseHistory(await fs.readFile(file('history.json'), 'utf8').catch(() => ''));
  // раньше адрес доступности был один и история писалась под «status»: переносим её на этот адрес
  const first = checkerSettings('status').urls?.[0];
  if (first && hist.renameChecker(state.history, 'status', `status:${first}`)) {
    state.historyDirty = true;
    console.log(`История доступности перенесена на адрес ${first}`);
  }
}

async function saveHistory(force = false) {
  if (!force && !state.historyDirty) return;
  if (hist.prune(state.history)) state.historyDirty = true;
  state.historyDirty = false;
  await writeAtomic('history.json', JSON.stringify(state.history));
}

// ---------- HTTP ----------

function safeEqual(a, b) {
  const x = crypto.createHash('sha256').update(a).digest();
  const y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
}

// 'ok' — пароль верный (или не задан), 'none' — пароля не прислали, 'bad' — неверный
function checkAuth(req) {
  if (!config.webPass) return 'ok';
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return 'none';
  const [u, ...rest] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':');
  const okUser = safeEqual(u, config.webUser);
  const okPass = safeEqual(rest.join(':'), config.webPass);
  return okUser && okPass ? 'ok' : 'bad';
}

const guard = createGuard({ maxFails: config.loginMaxFails, banSec: config.loginBanMinutes * 60 });

function sendBanned(res, ip, sec) {
  res.writeHead(429, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': String(sec), 'Cache-Control': 'no-store' });
  res.end(`Слишком много неверных паролей. Вход с ${ip} закрыт ещё на ${Math.ceil(sec / 60)} мин.\n`);
}

// Пускает дальше или сам отвечает 401/429.
function gate(req, res) {
  const ip = clientIp(req);
  const left = guard.bannedFor(ip);
  if (left) { sendBanned(res, ip, left); return false; }
  const a = checkAuth(req);
  if (a === 'ok') { guard.success(ip); return true; }
  if (a === 'bad' && guard.fail(ip, req.headers.authorization)) {
    console.warn(`Бан ${ip} на ${config.loginBanMinutes} мин: ${config.loginMaxFails} неверных пароля подряд`);
    sendBanned(res, ip, config.loginBanMinutes * 60);
    return false;
  }
  res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="xraycheck", charset="UTF-8"' });
  res.end('Unauthorized');
  return false;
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
    // чекеры ждут файл с узлами сами (runner/run-checker.sh), поэтому панель здорова и без подписки
    if (url.pathname === '/healthz') return send(res, 200, 'ok', 'text/plain');
    if (!gate(req, res)) return;
    if (req.method === 'GET' && STATIC[url.pathname]) {
      const [body, type] = staticCache[url.pathname];
      return send(res, 200, body, type);
    }
    if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, await buildState());
    // POST только с JSON: такой запрос чужой сайт не отправит без разрешения (CORS),
    // даже если браузер помнит пароль от панели
    if (req.method === 'POST' && req.headers['content-type']?.split(';')[0] !== 'application/json') {
      return send(res, 415, { error: 'нужен JSON' });
    }
    if (req.method === 'POST' && url.pathname === '/api/settings') {
      const body = await readJson(req);
      if (!Array.isArray(body.groups) || !Array.isArray(body.bridges)) return send(res, 400, { error: 'groups и bridges должны быть списками' });
      const groupSel = new Set(body.groups);
      const bridgeSel = new Set(body.bridges);
      const checkedAny = state.groups.some((g) => groupSel.has(g.key) && keptMembers(g, bridgeSel).length);
      if (!checkedAny) return send(res, 400, { error: 'Выберите хотя бы одно подключение и мост, иначе проверять нечего' });
      // всё проверяем до того, как что-то менять
      const cv = validateCheckers(body.checkers);
      if (cv.error) return send(res, 400, { error: cv.error });
      if (cv.value) {
        const after = Object.fromEntries(config.checkers.map((c) => [c.id, { ...checkerSettings(c.id), ...cv.value[c.id] }]));
        if (!Object.values(after).some((c) => c.enabled)) return send(res, 400, { error: 'Включите хотя бы одну проверку' });
      }
      applySelection('groups', body.groups, new Set(state.groups.map((g) => g.key)));
      applySelection('bridges', body.bridges, new Set(state.bridges));
      if (typeof body.autoAddNew === 'boolean') state.settings.autoAddNew = body.autoAddNew;
      if (cv.value) {
        for (const [id, o] of Object.entries(cv.value)) state.settings.checkers[id] = { ...state.settings.checkers[id], ...o };
      }
      await saveSettings();
      await writeCheckerFile();
      await writeCheckerEnvFiles();
      return send(res, 200, await buildState());
    }
    if (req.method === 'POST' && url.pathname === '/api/check') {
      // «Проверить сейчас»: метка в файле настроек → обёртка перезапускает чекер → он сразу проверяет
      const body = await readJson(req);
      const ids = Array.isArray(body.checkers) ? body.checkers : config.checkers.map((c) => c.id);
      const now = Date.now();
      let n = 0;
      for (const c of config.checkers) {
        if (!ids.includes(c.id) || !checkerSettings(c.id).enabled) continue;
        state.settings.checkers[c.id] = { ...state.settings.checkers[c.id], runAt: now };
        n++;
      }
      if (!n) return send(res, 400, { error: 'Нет включённых проверок' });
      await saveSettings();
      await writeCheckerEnvFiles();
      return send(res, 200, await buildState());
    }
    if (req.method === 'GET' && url.pathname === '/api/details') return send(res, 200, buildDetails());
    if (req.method === 'POST' && url.pathname === '/api/subscription') {
      // новую ссылку сначала проверяем: сохраняем, только если по ней пришла рабочая JSON-подписка
      const v = validateSubscriptionUrl((await readJson(req)).url);
      if (v.error) return send(res, 400, { error: v.error });
      let groups;
      try {
        groups = parseSubscription(await fetchSubscription(v.value));
      } catch (e) {
        return send(res, 400, { error: `Подписка не загрузилась: ${e.message}. Ссылка не сохранена.` });
      }
      if (!groups.length) return send(res, 400, { error: 'В подписке нет ни одного подключения. Ссылка не сохранена.' });
      await refreshing; // обновление по старой ссылке не должно перезаписать новую
      state.settings.subscriptionUrl = v.value;
      await saveSettings();
      await refreshSubscription();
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
  if (!config.checkers.length) console.warn('CHECKERS не задан: результаты проверок показываться не будут');
  if (!config.webPass) console.warn('WEB_PASSWORD не задан: панель открыта без пароля');
  await fs.mkdir(config.dataDir, { recursive: true });
  const hadSettings = await loadSettings();
  if (!state.settings.subscriptionUrl && config.initialSubscriptionUrl) {
    const v = validateSubscriptionUrl(config.initialSubscriptionUrl);
    if (v.value) {
      state.settings.subscriptionUrl = v.value;
      await saveSettings();
      console.log('Ссылка на подписку взята из SUBSCRIPTION_URL и сохранена в настройках; дальше меняйте её на сайте');
    }
  }
  await writeCheckerEnvFiles();
  await loadHistory();
  await refreshSubscription();
  if (!hadSettings) console.log('Первый запуск: выбраны все подключения и мосты');
  console.log(`Подключений: ${state.groups.length}, мостов: ${state.bridges.length}, отдано чекерам: ${state.writtenCount}`);
  if (state.self.size) console.log(`Самопроверка (этот же сервер): ${[...state.self].join(', ')}`);
  if (state.subscription.error) console.error(state.subscription.error);
  setInterval(() => refreshSubscription().catch(console.error), config.subscriptionRefresh * 1000).unref();
  setInterval(() => pollCheckers().catch(console.error), 20000).unref();
  setInterval(() => saveHistory().catch(console.error), 120000).unref();
  setInterval(() => guard.sweep(), 600000).unref();
  // docker stop: сохранить историю и выйти
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
      saveHistory(true).catch(console.error).finally(() => process.exit(0));
    });
  }
  server.listen(config.port, config.host, () => console.log(`Панель слушает ${config.host}:${config.port}`));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  start().catch((e) => { console.error(e.message); process.exit(1); });
}
