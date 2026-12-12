import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyHistory, record, uptime, prune, parseHistory, KEEP_DAYS } from '../history.js';
import { validateCheckers, downloadTimeout, config, parseCheckers } from '../server.js';

const base = { checker: 'status', group: 'G', host: 'h' };

test('история: аптайм и сбой открывается после двух неудач, закрывается первой удачей', () => {
  const h = emptyHistory();
  const t0 = 1_000_000;
  record(h, { ...base, t: t0, ok: true, latencyMs: 100 });
  record(h, { ...base, t: t0 + 60, ok: false });
  assert.equal(h.incidents.length, 0); // одна неудача — ещё не сбой
  record(h, { ...base, t: t0 + 120, ok: false });
  assert.equal(h.incidents.length, 1);
  assert.equal(h.incidents[0].start, t0 + 60);
  record(h, { ...base, t: t0 + 180, ok: true, latencyMs: 300 });
  assert.equal(h.incidents[0].end, t0 + 180);
  const u = uptime(h, 'status', 'G', 'h', 86400, t0 + 200);
  assert.equal(u.checks, 4);
  assert.equal(u.ratio, 0.5);
  assert.equal(u.avgLatencyMs, 200);
});

test('история: старое удаляется, битый файл — пустая история', () => {
  const h = emptyHistory();
  record(h, { ...base, t: 0, ok: true, latencyMs: 1 });
  prune(h, (KEEP_DAYS + 1) * 86400);
  assert.equal(uptime(h, 'status', 'G', 'h', 86400 * 365, (KEEP_DAYS + 1) * 86400), null);
  assert.deepEqual(parseHistory('{oops').incidents, []);
});

test('настройки чекеров: проверка значений', () => {
  config.checkers = parseCheckers('status=http://a,download=http://b');
  assert.ok(validateCheckers({ nope: {} }).error);
  assert.ok(validateCheckers({ status: { timeout: 1 } }).error);
  assert.ok(validateCheckers({ status: { url: 'ftp://x' } }).error);
  assert.ok(validateCheckers({ download: { minSpeed: 0 } }).error);
  assert.ok(validateCheckers({ status: { timeout: 10, url: 'https://www.youtube.com/generate_204' } }).value);
  assert.equal(downloadTimeout(1), 11);
});

test('ссылка на подписку: проверка и маскировка', async () => {
  const { validateSubscriptionUrl, maskUrl } = await import('../server.js');
  assert.ok(validateSubscriptionUrl('').error);
  assert.ok(validateSubscriptionUrl('ftp://x/y').error);
  assert.ok(validateSubscriptionUrl('не ссылка').error);
  assert.equal(validateSubscriptionUrl(' https://sub.example.com/abcd1234efgh ').value, 'https://sub.example.com/abcd1234efgh');
  assert.equal(maskUrl('https://sub.example.com/abcd1234efgh'), 'https://sub.example.com/abcd…efgh');
  assert.equal(maskUrl('https://sub.example.com/p/short'), 'https://sub.example.com/p/…');
});

test('история: последние 10 проверок, по часам, текущий сбой', async () => {
  const { recent, hourly, openSince } = await import('../history.js');
  const h = emptyHistory();
  const t0 = 3600 * 1000;
  for (let i = 0; i < 12; i++) record(h, { ...base, t: t0 + i * 60, ok: i < 10, latencyMs: 100 + i });
  const r = recent(h, 'status', 'G', 'h');
  assert.equal(r.length, 10);
  assert.deepEqual(r[0], { t: t0 + 120, ok: true, latencyMs: 102 });
  assert.deepEqual(r[9], { t: t0 + 660, ok: false, latencyMs: 0 });
  assert.equal(openSince(h, 'status', 'G', 'h'), t0 + 600);
  const hrs = hourly(h, 'status', 'G', 'h', 24, t0 + 700);
  assert.equal(hrs.length, 24);
  assert.deepEqual(hrs[23], { t: t0, ok: 10, total: 12, avgLatencyMs: 105 });
  assert.equal(hrs[0].total, 0);
});

test('несколько адресов доступности', async () => {
  const { validateCheckers, probes, config, parseCheckers, urlLabel } = await import('../server.js');
  config.checkers = parseCheckers('status=http://c-status:2112,download=http://c-dl:2112');
  assert.deepEqual(validateCheckers({ status: { url: 'http://a.example/' } }).value.status.urls, ['http://a.example/']); // прежний формат
  assert.ok(validateCheckers({ status: { urls: [] } }).error);
  assert.ok(validateCheckers({ status: { urls: ['http://a/', 'http://a/'] } }).error);
  assert.ok(validateCheckers({ status: { urls: ['http://a/', 'http://b/', 'http://c/', 'http://d/', 'http://e/'] } }).error);
  assert.ok(validateCheckers({ status: { urls: ['http://a/', 'ftp://b/'] } }).error);
  assert.equal(urlLabel('https://www.instagram.com/robots.txt'), 'Instagram');
  assert.equal(urlLabel('https://www.example.org/x'), 'example.org');
  // probes() читает настройки из состояния панели: по умолчанию один адрес Cloudflare
  const p = probes();
  assert.deepEqual(p.map((x) => [x.id, x.endpoint]), [
    ['status:http://cp.cloudflare.com/generate_204', 'http://c-status:2112'],
    ['download', 'http://c-dl:2112'],
  ]);
});

test('история переносится на адрес', async () => {
  const { renameChecker } = await import('../history.js');
  const h = emptyHistory();
  record(h, { ...base, t: 100, ok: false });
  record(h, { ...base, t: 200, ok: false });
  assert.equal(renameChecker(h, 'status', 'status:http://x/'), true);
  assert.deepEqual(Object.keys(h.series), ['status:http://x/\nG\nh']);
  assert.equal(h.incidents[0].checker, 'status:http://x/');
  assert.equal(renameChecker(h, 'status', 'status:http://x/'), false);
});
