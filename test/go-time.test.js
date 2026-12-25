// GO 时间换算：新写法必须和旧写法逐个输入都一致（包括换时日前后那几个小时的旧误差），并且不再每次新建格式化器
import test from 'node:test';
import assert from 'node:assert/strict';

let built = 0, formatted = 0;
const Real = Intl.DateTimeFormat;
Intl.DateTimeFormat = class extends Real {
  constructor(...a) { super(...a); built++; }
  formatToParts(d) { formatted++; return super.formatToParts(d); }
};
process.env.GO_API_KEY = 'test'; // 不去读钥匙串
await import('../server/agencies.js'); // go.js 与 agencies.js 互相引用，先加载这个
const { torontoToEpoch } = await import('../server/go.js');
Intl.DateTimeFormat = Real;
const builtAtLoad = built;

// 旧实现原样（只把格式化器提到外面，让测试快些；格式化器没有状态）
const FMT = new Real('en-US', { timeZone: 'America/Toronto', hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
function old(s) {
  if (!s) return null;
  const m = String(s).match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  const asUtc = Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  const p = Object.fromEntries(FMT.formatToParts(new Date(asUtc)).map(x => [x.type, x.value]));
  const tzAsUtc = Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((asUtc - (tzAsUtc - asUtc)) / 1000);
}
const str = t => new Date(t).toISOString().slice(0, 19).replace('T', ' ');
const same = s => assert.equal(torontoToEpoch(s), old(s), String(s));
const sweep = (from, to, stepSec) => { for (let t = Date.parse(from); t < Date.parse(to); t += stepSec * 1000) same(str(t)); };

test('已知时刻：冬令时、夏令时、无秒、T 分隔', () => {
  assert.equal(torontoToEpoch('2026-11-15 10:30:00'), Date.parse('2026-11-15T15:30:00Z') / 1000);
  assert.equal(torontoToEpoch('2026-07-15 10:30'), Date.parse('2026-07-15T14:30:00Z') / 1000);
  assert.equal(torontoToEpoch('2026-07-15T10:30:09'), Date.parse('2026-07-15T14:30:09Z') / 1000);
});

test('空值、坏字符串、越界字段与旧实现一致', () => {
  for (const s of [null, undefined, '', 0, 'x', 'null', '2026-03-08', '10:30:00', '2026/03/08 10:30:00', 20261115, {}, []]) {
    assert.equal(torontoToEpoch(s), null); same(s);
  }
  for (const s of ['2026-02-30 10:00:00', '2026-11-15 24:00:00', '2026-13-01 00:00:00', '2026-00-00 00:00:00', '9999-99-99 99:99:99',
    '2026-11-15 10:30:0', '2026-11-15 10:30:00.123', '2026-11-15T10:30:00-05:00', ' 2026-11-15 10:30:00 ', new Date(0).toISOString()]) same(s);
});

test('两次换时日前后逐分钟一致，包括跳过的和重复的一小时', () => {
  for (const d of ['2026-03-08', '2026-11-01', '2027-03-14', '2027-11-07']) {
    sweep(`${d}T00:00:00Z`, `${d}T12:00:00Z`, 59);
    for (const h of ['01', '02', '03', '06', '07']) for (const m of ['00:00', '00:01', '30', '59:59']) same(`${d} ${h}:${m}`);
  }
  // 旧误差照旧保留：换时后的几个小时差 1 小时
  assert.equal(torontoToEpoch('2026-03-08 03:00:00') - Date.parse('2026-03-08T07:00:00Z') / 1000, 3600);
  assert.equal(torontoToEpoch('2026-11-01 02:00:00') - Date.parse('2026-11-01T07:00:00Z') / 1000, -3600);
});

test('全年与历史日期一致，包括不在整点的旧时差变更', () => {
  sweep('2026-01-01T00:00:00Z', '2028-01-01T00:00:00Z', 7321);
  sweep('1895-01-01T05:00:00Z', '1895-01-01T06:00:00Z', 1);
  sweep('1919-03-31T04:00:00Z', '1919-03-31T05:00:00Z', 1);
  sweep('1969-12-31T22:00:00Z', '1970-01-01T02:00:00Z', 1);
  for (const s of ['0000-01-01 00:00:00', '0099-12-31 23:59:59', '0100-01-01 03:00:00', '0100-01-01 05:30:00']) same(s);
});

test('不再每次新建格式化器；同一小时只算一次；记忆表有上限', () => {
  assert.ok(builtAtLoad >= 1);
  const day = Date.parse('2031-05-05T00:00:00Z');
  formatted = 0;
  for (let i = 0; i < 330; i++) torontoToEpoch(str(day + i * 1000));
  assert.equal(formatted, 1);
  for (let h = 0; h < 1200; h++) torontoToEpoch(str(day + h * 3600e3));
  assert.ok(formatted <= 1202);
  const before = formatted;
  torontoToEpoch(str(day));       // 最早的一小时已被清掉，要重算
  assert.equal(formatted, before + 1);
  assert.equal(built, builtAtLoad);
});
