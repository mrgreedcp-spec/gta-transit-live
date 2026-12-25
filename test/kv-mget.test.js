// 启动时批量载入：真的 kv.js + 假的 Upstash（替换 fetch）。检查分批、缺失的 key、重试一次、失败不改内存、命令数。
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

process.env.UPSTASH_REDIS_REST_URL = 'http://kv.test'; process.env.UPSTASH_REDIS_REST_TOKEN = 'x';
process.env.VAPID_PUBLIC_KEY = 'p'; process.env.VAPID_PRIVATE_KEY = 'k';
mock.module('web-push', { namedExports: { setVapidDetails() {}, generateVAPIDKeys: () => ({}), async sendNotification() {} } });
const store = new Map(); let cmds = [], fault = () => null;
globalThis.fetch = async (url, { body }) => {
  const c = JSON.parse(body); cmds.push(c);
  const f = fault(c); if (f instanceof Error) throw f;
  if (f) return new Response(JSON.stringify(f), { status: 400 });
  const get = k => store.get(k) ?? null;
  return new Response(JSON.stringify({ result: c[0] === 'GET' ? get(c[1]) : c[0] === 'MGET' ? c.slice(1).map(get) : 'OK' }));
};
const put = (k, v) => store.set('gta:' + k, JSON.stringify(v));
const reset = () => { store.clear(); cmds = []; fault = () => null; };
const names = () => cmds.map(c => c[0]);
mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
const flush = async () => { for (let i = 0; i < 50; i++) await new Promise(r => setImmediate(r)); };
const { kvMGet } = await import('../server/kv.js');
const A = await import('../server/accounts.js');
const P = await import('../server/push.js');

test('分批读取：顺序对应，没有的 key 是 null，空列表不发命令', async () => {
  reset();
  assert.deepEqual(await kvMGet([]), []);
  assert.equal(cmds.length, 0);
  const keys = Array.from({ length: 120 }, (_, i) => 'k' + i);
  keys.forEach((k, i) => { if (i % 7) put(k, { i, s: '中文' }); });
  assert.deepEqual(await kvMGet(keys), keys.map((k, i) => (i % 7 ? { i, s: '中文' } : null)));
  assert.deepEqual(cmds.map(c => [c[0], c.length - 1]), [['MGET', 50], ['MGET', 50], ['MGET', 20]]);
});

test('一批失败：只重试这一批一次；再失败就抛出原来的错误', async () => {
  reset();
  const keys = Array.from({ length: 60 }, (_, i) => 'k' + i); keys.forEach(k => put(k, k));
  let left = 1; fault = c => (c[1] === 'gta:k50' && left-- > 0 ? new Error('socket closed') : null);
  let p = kvMGet(keys); await flush();
  assert.equal(cmds.length, 2);                      // 300 毫秒之前不重试
  mock.timers.tick(300);
  assert.deepEqual(await p, keys);
  assert.deepEqual(cmds.map(c => c[1]), ['gta:k0', 'gta:k50', 'gta:k50']);
  cmds = []; fault = () => ({ error: 'ERR down' });
  p = assert.rejects(kvMGet(['k1']), /Upstash: ERR down/); await flush();
  mock.timers.tick(300); await p;
  assert.equal(cmds.length, 2);
});

const seedAccounts = n => {
  put('acct:index', Array.from({ length: n }, (_, i) => 'u' + i));
  for (let i = 0; i < n; i++) { put('acct:user:u' + i, { id: 'u' + i, name: 'name' + i, pw: {}, sessions: [] }); put('acct:data:u' + i, { favs: [], rev: i, rules: [] }); }
};
test('载入账号：50 个账号 3 条命令；缺用户记录的跳过，只有数据没有用户的不算', async () => {
  reset(); A._reset(); seedAccounts(50);
  store.delete('gta:acct:user:u3'); store.delete('gta:acct:data:u4');
  await A.initAccounts();
  assert.deepEqual(names(), ['GET', 'MGET', 'MGET']);
  assert.equal(A.acctState.ready, true); assert.equal(A.userCount(), 49);
  assert.equal(A.userById('u3'), null); assert.equal(A.getData('u3').rev, 0); assert.equal(A.uidByName('name3'), null);
  assert.equal(A.getData('u4').rev, 0); assert.equal(A.getData('u49').rev, 49); assert.equal(A.uidByName('name49'), 'u49');
});

test('账号载入到一半失败：内存不变、不放行，3 秒后自动重试成功', async () => {
  reset(); A._reset(); seedAccounts(50);
  fault = c => (c[1] === 'gta:acct:user:u25' ? new Error('timeout') : null);   // 第一批成功，第二批一直失败
  const p = A.initAccounts(); await flush(); mock.timers.tick(300); await p;
  assert.equal(A.acctState.ready, false); assert.equal(A.userCount(), 0);
  await assert.rejects(A.register({ name: 'newbie', password: 'long-enough-1', invite: 'x' }), { code: 503 });
  fault = () => null; mock.timers.tick(3000); await flush();
  assert.equal(A.acctState.ready, true); assert.equal(A.userCount(), 50);
});

test('载入设备：失败时一台都不进内存，也不接受订阅；重试后全部载入，读索引后被删的设备跳过', async () => {
  reset();
  const ids = Array.from({ length: 300 }, (_, i) => 'd' + i);
  put('push:index', ids); ids.forEach(id => { if (id !== 'd7') put('push:dev:' + id, { sub: {}, rules: [] }); });
  fault = c => (c[1] === 'gta:push:dev:d250' ? new Error('timeout') : null);
  const p = P.initPush(async () => []); await flush(); mock.timers.tick(300); await p;
  assert.equal(P.pushState.enabled, false); assert.equal(P.digestStats().devices, 0);
  await assert.rejects(P.subscribe({}, 'zh'), { code: 503 });
  await P.unsubscribe('d1');
  assert.ok(!names().includes('SET'));               // 没载入完就不能写索引（否则会把其他设备从索引里抹掉）
  cmds = []; fault = () => null; mock.timers.tick(P.RETRY_MS); await flush();
  assert.equal(P.pushState.enabled, true); assert.equal(P.digestStats().devices, 299);
  assert.deepEqual(names(), ['GET', ...Array(6).fill('MGET')]);
});
