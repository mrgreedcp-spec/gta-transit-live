// 启动顺序：时刻表解析很吃 CPU，要等账号和设备第一次载入结束再开始；KV 卡住时最多等 3 秒。
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

for (const k of ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'RENDER', 'SEO_GUIDE', 'ADMIN_USER']) delete process.env[k];
Object.assign(process.env, { ACCOUNTS: '1', APP_PASSWORD: 'invite-code-1', SESSION_SECRET: 's'.repeat(40), FEEDBACK: '0' });
const url = p => new URL('../server/' + p, import.meta.url).href;
let gate, loads = [], pushInit = async () => {}, acctInit = () => gate.promise;
mock.module('node:http', { defaultExport: { createServer: () => ({ listen() {} }) } });
mock.module(url('static.js'), { namedExports: { store: {}, loadStatic: async a => { loads.push(a.id); },
  staticStatus() {}, searchStops() {}, stopsNear() {}, stopsInBbox() {}, shapeOf() {}, routeShapes() {} } });
const names = ['pushState', 'vapidPublicKey', 'subscribe', 'unsubscribe', 'getRules', 'addRule', 'deleteRule', 'sendTest', 'notifyAll', 'getDigest', 'setDigest', 'sendDigestNow', 'digestSchedule', 'digestStats',
  'usePushAccounts', 'acctRules', 'acctAddRule', 'acctDeleteRule', 'acctGetDigest', 'acctSetDigest', 'acctUnsubscribe', 'acctSendTest', 'acctSendDigestNow', 'rebindSession', 'deviceCountByUser'];
mock.module(url('push.js'), { namedExports: { ...Object.fromEntries(names.map(n => [n, () => {}])), initPush: () => pushInit() } });
mock.module(url('auth-accounts.js'), { namedExports: { accountsOn: false, accountsWanted: false, accountsWhyOff: '', startAccounts: () => acctInit(),
  sessionCookie() {}, clearCookies: [], badOrigin() {}, handleAccountAuth() {} } });
mock.timers.enable({ apis: ['setTimeout'] });
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
let n = 0;
const boot = async () => { loads = []; gate = Promise.withResolvers(); await import(`${url('index.js')}?run=${n++}`); await flush(); };

test('账号和设备都载入后才开始加载时刻表', async () => {
  const push = Promise.withResolvers(); pushInit = () => push.promise;
  await boot();
  assert.deepEqual(loads, []);
  gate.resolve(); await flush();
  assert.deepEqual(loads, []);                       // 设备还没载入
  push.resolve(); await flush();
  assert.ok(loads.length > 3);
});

test('KV 一直没有结果：3 秒后照常加载时刻表，且只加载一遍', async () => {
  pushInit = async () => {};
  await boot();
  mock.timers.tick(2999); await flush();
  assert.deepEqual(loads, []);
  mock.timers.tick(1); await flush();
  const once = [...loads]; assert.ok(once.length > 3);
  gate.resolve(); await flush();
  assert.deepEqual(loads, once);
});

test('推送初始化失败也不挡时刻表；没有账号和推送时不等待', async () => {
  pushInit = async () => { throw new Error('no vapid'); }; acctInit = () => null;
  await boot();
  assert.ok(loads.length > 3);
});
