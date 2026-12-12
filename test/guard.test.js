import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGuard, clientIp } from '../guard.js';

test('бан после 3 разных неверных паролей, на 2 часа', () => {
  let t = 1000;
  const g = createGuard({ maxFails: 3, banSec: 7200, now: () => t });
  assert.equal(g.fail('1.1.1.1', 'a'), false);
  assert.equal(g.fail('1.1.1.1', 'a'), false); // тот же пароль повторно не считается
  assert.equal(g.fail('1.1.1.1', 'b'), false);
  assert.equal(g.bannedFor('1.1.1.1'), 0);
  assert.equal(g.fail('1.1.1.1', 'c'), true);
  assert.equal(g.bannedFor('1.1.1.1'), 7200);
  assert.equal(g.bannedFor('2.2.2.2'), 0); // другой IP не затронут
  g.success('1.1.1.1'); // верный пароль во время бана не снимает бан
  t += 7199;
  assert.equal(g.bannedFor('1.1.1.1'), 1);
  t += 1;
  assert.equal(g.bannedFor('1.1.1.1'), 0);
});

test('верный пароль сбрасывает счётчик, старые ошибки забываются', () => {
  let t = 0;
  const g = createGuard({ maxFails: 3, banSec: 7200, now: () => t });
  g.fail('ip', 'a'); g.fail('ip', 'b');
  g.success('ip');
  assert.equal(g.fail('ip', 'c'), false);
  assert.equal(g.fail('ip', 'd'), false);
  t += 7200; // окно прошло
  assert.equal(g.fail('ip', 'e'), false);
  assert.equal(g.size(), 1);
});

test('IP посетителя', () => {
  const req = (h, a) => ({ headers: h, socket: { remoteAddress: a } });
  assert.equal(clientIp(req({ 'x-real-ip': '203.0.113.5' }, '127.0.0.1')), '203.0.113.5');
  assert.equal(clientIp(req({ 'x-real-ip': 'мусор' }, '::ffff:172.18.0.1')), '172.18.0.1');
  assert.equal(clientIp(req({}, '2001:db8::1')), '2001:db8::1');
});
