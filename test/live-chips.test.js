import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

// 截出筛选面板的 renderChips，用假 DOM 跑
const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const at = source.indexOf("  $('#' + id).onchange"), from = source.indexOf('\n}\n', at) + 3;
const code = source.slice(from, source.indexOf("$('#routeChips').addEventListener", from));
const names = ['10', '9', '9A', '100', '1', 'Lakeshore West', 'b2', 'B10', 'B2', '505', '05', '5', null, 'Élan', '29'];

function panel() {
  const el = { hidden: false, writes: 0, set innerHTML(h) { this.html = h; this.writes++; } };
  const ctx = {
    $: () => el, esc: s => String(s ?? ''), hiddenRoutes: new Set(), agencies: [{ id: 'ttc', name: 'TTC', color: '#d00' }],
    lastVehicles: names.map((routeShort, i) => ({ agency: 'ttc', id: String(i), routeShort, routeColor: '#fff', textColor: '#000' })),
  };
  vm.runInNewContext(code, ctx, { filename: 'public/app.js' });
  return { el, ctx, routes: () => [...el.html.matchAll(/data-route="ttc:([^"]*)"/g)].map(m => m[1]) };
}

test('线路排序与原来的 localeCompare 一致', () => {
  const p = panel(); p.ctx.renderChips();
  const want = names.map(String).sort((x, y) => x.localeCompare(y, 'en', { numeric: true }));
  assert.deepEqual(p.routes(), want);
});

test('内容相同就不重建面板；隐藏线路、线路增减、清空都会重建', () => {
  const p = panel(); p.ctx.renderChips(); p.ctx.renderChips();
  assert.equal(p.el.writes, 1);
  p.ctx.hiddenRoutes.add('ttc:29'); p.ctx.renderChips();
  assert.equal(p.el.writes, 2); assert.match(p.el.html, /chip off" data-route="ttc:29"/);
  p.ctx.lastVehicles = p.ctx.lastVehicles.slice(1); p.ctx.renderChips();
  assert.equal(p.el.writes, 3); assert.ok(!p.routes().includes('10'));
  p.ctx.lastVehicles = []; p.ctx.renderChips(); p.ctx.renderChips();
  assert.equal(p.el.writes, 4); assert.match(p.el.html, /暂无在跑的车辆/);
});
