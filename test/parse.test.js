import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSubscription, parseCheckers } from '../server.js';

const vless = 'vless://id@bridge.example.com:443?type=xhttp&security=reality#%F0%9F%87%B1%F0%9F%87%BB%20%D0%9B%D0%B0%D1%82%D0%B2%D0%B8%D1%8F';
const vmess = 'vmess://' + Buffer.from(JSON.stringify({ ps: 'VMess узел', add: 'a.example', port: 8443 })).toString('base64');

test('base64-подписка: имя, хост, порт', () => {
  const nodes = parseSubscription(Buffer.from([vless, vmess, 'мусор'].join('\n')).toString('base64'));
  assert.equal(nodes.length, 2);
  assert.deepEqual([nodes[0].name, nodes[0].host, nodes[0].port], ['🇱🇻 Латвия', 'bridge.example.com', '443']);
  assert.deepEqual([nodes[1].name, nodes[1].host, nodes[1].port], ['VMess узел', 'a.example', '8443']);
  assert.equal(nodes[0].link, vless);
});

test('подписка открытым текстом', () => {
  assert.equal(parseSubscription(`${vless}\n${vless}\n`).length, 2);
});

test('одинаковые имена получают разные ключи', () => {
  const keys = parseSubscription(`${vless}\n${vless}`).map((n) => n.key);
  assert.deepEqual(keys, ['🇱🇻 Латвия', '🇱🇻 Латвия #2']);
});

test('пустой или битый ответ', () => {
  assert.deepEqual(parseSubscription(''), []);
  assert.deepEqual(parseSubscription('<html>не подписка</html>'), []);
});

test('CHECKERS', () => {
  assert.deepEqual(parseCheckers('status=http://a:2112/, download=http://b:2112'), [
    { id: 'status', label: 'Доступность', url: 'http://a:2112' },
    { id: 'download', label: 'Скачивание', url: 'http://b:2112' },
  ]);
});
