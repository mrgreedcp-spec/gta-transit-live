// 推送并行：没响应的设备不拖累别人、并发上限、每台设备的顺序、去重 / once / 410、几台设备同时失效时的索引。
// web-push 和 kv 用假的，什么时候完成由测试控制，不看真实时间。
import { test, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const flush = async (n = 60) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
const calls = [], held = [], hang = new Set(), gone = new Set(), broken = new Set();   // calls：按开始顺序的每次发送
let inflight = 0, peak = 0, peakDev = 0; const byDev = new Map();
mock.module('web-push', { namedExports: {
  setVapidDetails() {}, generateVAPIDKeys: () => ({}),
  async sendNotification(sub, payload) {
    const n = sub.endpoint.split('/').pop(), own = (byDev.get(n) || 0) + 1;
    calls.push({ n, ...JSON.parse(payload) });
    byDev.set(n, own); peakDev = Math.max(peakDev, own); peak = Math.max(peak, ++inflight);
    try {
      if (hang.has(n)) await new Promise((_, no) => held.push(() => no(new Error('Socket timeout'))));
      else await new Promise(r => setImmediate(r));
      if (gone.has(n)) throw Object.assign(new Error('gone'), { statusCode: 410 });
      if (broken.has(n)) throw Object.assign(new Error('server error'), { statusCode: 500 });
    } finally { inflight--; byDev.set(n, byDev.get(n) - 1); }
  },
} });
const store = new Map(), writes = [];
let kvDelay = () => 0, kvFail = () => false;   // kvDelay：这次写要多等几轮
const kvOp = async (op, k, apply) => { writes.push([op, k]); await flush(kvDelay(op, k)); if (kvFail(op, k)) throw new Error('Upstash: timeout'); apply(); };
mock.module(new URL('../server/kv.js', import.meta.url).href, { namedExports: {
  kvPersistent: true,
  kvGet: async k => (store.has(k) ? structuredClone(store.get(k)) : null),
  kvMGet: async ks => ks.map(k => structuredClone(store.get(k) ?? null)),   // 启动批量载入（PR 2）会用到；现在没人调用
  kvSet: (k, v) => { const copy = structuredClone(v); return kvOp('set', k, () => store.set(k, copy)); },
  kvDel: k => kvOp('del', k, () => store.delete(k)),
} });
process.env.VAPID_PUBLIC_KEY = 'p'; process.env.VAPID_PRIVATE_KEY = 'k';

// 多伦多 2026-11-17（周二）08:00:00 = UTC 13:00:00
mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.parse('2026-11-17T13:00:00Z') });
const P = await import('../server/push.js');
let fetching = 0, peakFetch = 0, bus = 'T1';
await P.initPush(async (ag, id) => {
  peakFetch = Math.max(peakFetch, ++fetching);
  await new Promise(r => setImmediate(r)); fetching--;
  if (id === 'bad') throw new Error('feed down');
  return [{ routeShort: '9', headsign: 'East', time: Math.floor(Date.now() / 1000) + 120, tripId: bus }];
});
const tick = async (rounds = 400) => { mock.timers.tick(30000); await flush(rounds); };
let ids = {};
const add = async (n, rules = 1, extra = {}) => {
  ids[n] = (await P.subscribe({ endpoint: `https://fcm.googleapis.com/fcm/send/${n}`, keys: { p256dh: 'a', auth: 'b' } }, 'zh')).id;
  for (let k = 0; k < rules; k++) await P.addRule(ids[n], { stop: { agency: 'go', id: `S${k}`, name: `站${k}` }, lead: 5, ...extra });
  return ids[n];
};
const of = n => calls.filter(c => c.n === n), titles = n => of(n).map(c => c.title);
const release = async () => { hang.clear(); while (held.length) held.shift()(); await flush(400); };
afterEach(async () => {
  kvDelay = () => 0; kvFail = () => false; await release();
  for (const id of Object.values(ids)) await P.unsubscribe(id);
  ids = {}; calls.length = writes.length = 0; peak = peakDev = peakFetch = 0; gone.clear(); broken.clear();
  bus = 'T' + (+bus.slice(1) + 1);
});

test('一台设备没响应：别的设备照常收到全部提醒，内容和顺序与逐条发送相同；检查不叠加', async () => {
  hang.add('dead');
  for (const n of ['a', 'dead', 'b', 'c']) await add(n, 3);
  await tick();
  for (const n of ['a', 'b', 'c']) {
    assert.deepEqual(of(n).map(({ title, body, url }) => [title, body, url]), [0, 1, 2].map(k => [`站${k}`, '9 路（East） 2 分钟后到站', `/?stop=go%3AS${k}`]));
  }
  assert.equal(of('dead').length, 1);          // 还卡在第一条，只占一个名额
  const n = calls.length; bus = 'later';
  await tick(); assert.equal(calls.length, n);   // 上次检查没结束，不开始新的
  bus = 'T1'; await release();
  assert.deepEqual(titles('dead'), ['站0', '站1', '站2']);
  await tick(); assert.equal(calls.length, 12);  // 同一班车不重复推
});

test('并发上限：总数不超过 10，每台设备 1 条，到站数据 3 个', async () => {
  for (let i = 0; i < 25; i++) await add('d' + i, 8);
  await tick(1500);
  assert.equal(calls.length, 200);
  assert.equal(peak, 10); assert.equal(peakDev, 1); assert.equal(peakFetch, 3);
  for (let i = 0; i < 25; i++) assert.deepEqual(titles('d' + i), [0, 1, 2, 3, 4, 5, 6, 7].map(k => '站' + k));
});

test('没响应的设备比名额还多：超时后名额让出来，其他设备都能收到', async () => {
  for (let i = 0; i < 12; i++) { hang.add('x' + i); await add('x' + i); }
  await add('ok');
  await tick(); assert.equal(of('ok').length, 0);
  held.splice(0, 3).forEach(f => f()); await flush();
  assert.equal(of('ok').length, 1);
});

test('几台设备同时失效：各只试一次，索引最后正确，写入次数不增加', async () => {
  for (const n of ['g1', 'g2', 'g3', 'g4', 'ok']) await add(n, 3);
  for (const n of ['g1', 'g2', 'g3', 'g4']) gone.add(n);
  writes.length = 0; let slow = 200;
  kvDelay = (op, k) => (k === 'push:index' ? (slow = Math.max(0, slow - 100)) : 0);   // 先发的索引写得最慢
  await tick(1500);
  for (const n of ['g1', 'g2', 'g3', 'g4']) { assert.equal(of(n).length, 1); assert.equal(store.has('push:dev:' + ids[n]), false); }
  assert.deepEqual(titles('ok'), ['站0', '站1', '站2']);
  assert.deepEqual(store.get('push:index'), [ids.ok]);
  const w = writes.filter(([, k]) => k === 'push:index').length;
  assert.ok(w >= 1 && w <= 4, `${w} 次`);
});

test('摘要途中失效的设备：只试一次，不会因为 once 规则又被写回存储', async () => {
  await add('g', 2, { once: true }); gone.add('g');
  await P.setDigest(ids.g, { enabled: true, at: '08:00', days: [2], stops: [{ agency: 'go', id: 'S0', name: '站0' }] }); P.getDigest(ids.g).lastDate = null;
  await tick();
  assert.equal(of('g').length, 1);
  assert.equal(store.has('push:dev:' + ids.g), false);
});

test('失效时存储出错：其他设备照常收到', async () => {
  await add('g', 2); await add('ok', 2); gone.add('g');
  kvFail = () => true;
  await tick();
  assert.equal(of('g').length, 1); assert.deepEqual(titles('ok'), ['站0', '站1']);
  assert.match(P.pushState.lastError, /Upstash/);
});

test('once：推过（包括失败）就停用；某次保存出错不影响后面的规则', async () => {
  await add('a', 3, { once: true }); await add('f', 1, { once: true }); await add('keep', 1); broken.add('f');
  let failed = 0; kvFail = (op, k) => k === 'push:dev:' + ids.a && !failed++;
  await tick();
  assert.deepEqual(P.getRules(ids.a).map(r => r.enabled), [false, false, false]);
  assert.deepEqual(store.get('push:dev:' + ids.a).rules.map(r => r.enabled), [false, false, false]);
  assert.equal(store.get('push:dev:' + ids.f).rules[0].enabled, false);
  bus = 'T' + (+bus.slice(1) + 1); const n = calls.length;
  await tick();   // 下一班车：只剩没设 once 的
  assert.deepEqual(calls.slice(n).map(c => c.n), ['keep']);
});

test('每日摘要：没响应的设备不拖累别人的摘要和提醒；成功才记今天已发；摘要先于提醒', async () => {
  const dg = { enabled: true, at: '08:00', days: [2], stops: [{ agency: 'go', id: 'S0', name: '站0' }, { agency: 'go', id: 'bad', name: '坏站' }] };
  hang.add('dead'); broken.add('f');
  for (const n of ['dead', 'f', 'a', 'b']) { await add(n); await P.setDigest(ids[n], dg); P.getDigest(ids[n]).lastDate = null; }
  await tick();
  for (const n of ['a', 'b']) {
    assert.deepEqual(of(n).map(c => c.tag.slice(0, 2)), ['di', 'r-']);
    assert.equal(of(n)[0].body, '站0：9 2分\n坏站：—');
    assert.equal(store.get('push:dev:' + ids[n]).digest.lastDate, '2026-11-17');
  }
  assert.equal(P.getDigest(ids.dead).lastDate, null); assert.equal(P.getDigest(ids.f).lastDate, null);
  await release();
  assert.deepEqual(of('dead').map(c => c.tag.slice(0, 2)), ['di', 'r-']);
  assert.equal(P.getDigest(ids.dead).lastDate, null);
  const n = calls.length; broken.clear();
  await tick();   // 没成功的下一轮重发，成功的不重复
  assert.deepEqual(calls.slice(n).map(c => c.n).sort(), ['dead', 'f']);
});

test('notifyAll：没响应的设备不拖累别人，返回成功台数', async () => {
  hang.add('dead'); gone.add('g');
  for (const n of ['dead', 'g', 'a', 'b']) await add(n, 0);
  const p = P.notifyAll({ title: 't', body: 'b', tag: 'n', key: 'k1' });
  await flush();
  assert.equal(of('a').length + of('b').length, 2);
  await release();
  assert.deepEqual(await p, { devices: 4, sent: 2 });
  assert.equal((await P.notifyAll({ title: 't', body: 'b', tag: 'n', key: 'k1' })).duplicate, true);
});
