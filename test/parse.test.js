import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSubscription, bridgesOf, checkerNames, parseCheckers, parseMap } from '../server.js';

const vless = (tag, address) => ({ tag, protocol: 'vless', settings: { vnext: [{ address, port: 443, users: [{ id: 'x' }] }] } });
const sub = [
  { remarks: '🇱🇻 Латвия', outbounds: [vless('proxy', 'b1.example'), vless('proxy-2', 'b2.example'), vless('proxy-3', 'b3.example'), { tag: 'direct', protocol: 'freedom' }] },
  { remarks: 'LTE', outbounds: [vless('proxy', 'cdn.example'), { tag: 'block', protocol: 'blackhole' }] },
  { remarks: 'Россия (обратный VPN) 🇷🇺 ', outbounds: [vless('proxy', 'b1.example'), vless('proxy-2', 'b2.example')] },
];

test('JSON-подписка: группы, участники, мосты', () => {
  const groups = parseSubscription(JSON.stringify(sub));
  assert.deepEqual(groups.map((g) => g.key), ['🇱🇻 Латвия', 'LTE', 'Россия (обратный VPN) 🇷🇺']);
  assert.equal(groups[2].remarks, 'Россия (обратный VPN) 🇷🇺 '); // для чекера — как в подписке
  assert.deepEqual(groups[0].members.map((m) => [m.tag, m.host, m.port]), [['proxy', 'b1.example', '443'], ['proxy-2', 'b2.example', '443'], ['proxy-3', 'b3.example', '443']]);
  assert.deepEqual(bridgesOf(groups), ['b1.example', 'b2.example', 'b3.example']); // LTE — не мост
});

test('имена как у xray-checker', () => {
  const [lv] = parseSubscription(JSON.stringify(sub));
  assert.deepEqual(checkerNames(lv.remarks, lv.members), ['🇱🇻 Латвия | proxy', '🇱🇻 Латвия | proxy-2', '🇱🇻 Латвия | proxy-3']);
  assert.deepEqual(checkerNames(lv.remarks, lv.members.slice(1, 2)), ['🇱🇻 Латвия']); // один участник — имя группы
  const dup = [{ tag: 'p', host: 'a', port: '1' }, { tag: 'p', host: 'b', port: '2' }];
  assert.deepEqual(checkerNames('X', dup), ['X | p (a:1)', 'X | p (b:2)']);
});

test('не JSON и заглушки панели — понятная ошибка', () => {
  assert.throws(() => parseSubscription('dmxlc3M6Ly8='), /не JSON/);
  assert.throws(() => parseSubscription(JSON.stringify([{ remarks: 'App not supported', outbounds: [vless('proxy', '0.0.0.0')] }])), /заглушку/);
});

test('CHECKERS и BRIDGE_NAMES', () => {
  assert.deepEqual(parseCheckers('status=http://a:2112/, download=http://b:2112'), [
    { id: 'status', label: 'Доступность', url: 'http://a:2112' },
    { id: 'download', label: 'Скачивание', url: 'http://b:2112' },
  ]);
  assert.deepEqual([...parseMap('b1.example=RU1 · fatmetal,b2.example=RU2')], [['b1.example', 'RU1 · fatmetal'], ['b2.example', 'RU2']]);
});
