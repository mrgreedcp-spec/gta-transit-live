import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

// app.js 是普通脚本，没有导出：截出「常量」和「平滑移动」两段，用假时钟、假地图跑
const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const cut = (from, to) => source.slice(source.indexOf(from), source.indexOf(to));
const code = cut('const REFRESH_MS', 'const $ =') + cut('// ---------- 平滑移动', 'function bearingOf');
const LAT = 43.7, LON = -79.5;
const mPerPx = z => 156543 * Math.cos(LAT * Math.PI / 180) / 2 ** z;

function app({ zoom = 13, reduced = false } = {}) {
  let now = 1000, seq = 0;
  const timers = new Map(), on = {}, stat = { wakes: 0, sets: 0 };
  const point = (x, y) => ({ x, y, equals: p => p.x === x && p.y === y });
  const add = (fn, ms) => { timers.set(++seq, { fn, at: now + ms }); return seq; };
  const map = {
    zoom, _animatingZoom: false, getZoom: () => map.zoom,
    on(name, fn) { (on[name] ||= []).push(fn); },
    latLngToLayerPoint([la, lo]) { const k = 111000 / mPerPx(map.zoom); return point(Math.round((lo - LON) * Math.cos(LAT * Math.PI / 180) * k), Math.round((LAT - la) * k)); },
  };
  const document = { hidden: false, addEventListener(name, fn) { (on[name] ||= []).push(fn); } };
  const ctx = {
    map, document, selected: null, markers: new Map(), vkey: v => v.id, performance: { now: () => now },
    matchMedia: () => ({ matches: reduced }), setTimeout: (fn, ms = 0) => add(fn, ms), clearTimeout: id => timers.delete(id),
    requestAnimationFrame: fn => add(() => fn(now), 1000 / 60),
  };
  vm.runInNewContext(code, ctx, { filename: 'public/app.js' });
  const a = {
    ctx, map, document, stat, timers,
    fire(name) { for (const f of on[name] || []) f({ type: name }); },
    // 走到 now + ms：按时间顺序触发定时器；each 在每次醒来后调用
    run(ms, each) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].sort((x, y) => x[1].at - y[1].at)[0];
        if (!next || next[1].at > end) break;
        timers.delete(next[0]); now = Math.max(now, next[1].at); stat.wakes++; next[1].fn(); each?.(now);
      }
      now = end;
    },
    // 一次刷新：每辆车往东开 metres 米
    refresh(metres) {
      const vs = metres.map((m, i) => ({ id: 'v' + i, lat: LAT, lon: (a.lon?.[i] ?? LON) + m / 111000 / Math.cos(LAT * Math.PI / 180) }));
      a.lon = vs.map(v => v.lon); ctx.updateMotion(vs);
      for (const v of vs) { if (!ctx.markers.has(v.id)) ctx.markers.set(v.id, { kind: a.kind || 'dom', v, m: { ll: [v.lat, v.lon], getLatLng() { return this.ll; }, setLatLng(p) { this.ll = p; stat.sets++; } } }); else ctx.markers.get(v.id).v = v; }
      return vs;
    },
    offBy(id) { const r = ctx.markers.get(id), p = map.latLngToLayerPoint(r.m.ll), q = map.latLngToLayerPoint(ctx.posOf(id, r.v)); return Math.abs(p.x - q.x); },
  };
  return a;
}

test('步长：每步约半个像素，放大后不低于 50ms，缩小一级翻倍', () => {
  const a = app();
  for (let z = 8; z <= 19; z++) {
    const ms = vm.runInNewContext(`stepMs(${z})`, a.ctx);
    assert.ok(ms >= 50, `z${z}`);
    if (ms > 50) assert.ok(Math.abs(15 * ms / 1000 / mPerPx(z) - 0.5) < 0.01, `z${z}`);
  }
  assert.ok(Math.abs(vm.runInNewContext('stepMs(10) / stepMs(11)', a.ctx) - 2) < 1e-9);
});

test('补间期间只在像素变化时更新车标，误差不超过 1 像素，走完就停', () => {
  for (const kind of ['dom', 'cv']) for (const [zoom, maxWakes] of [[10, 8], [13, 50]]) {
    const a = app({ zoom }); a.kind = kind;
    a.refresh([0, 0, 0]); a.run(5000);
    assert.equal(a.stat.wakes, 0, '没有车在动，不启动循环');
    a.refresh([0, 100, 290]); // 静止、慢车、约 15 米/秒
    let px = new Map(), worst = 0;
    const seen = () => { for (const [k, r] of a.ctx.markers) px.set(k, a.map.latLngToLayerPoint(r.m.ll).x); };
    seen();
    a.run(25000, now => {
      const before = [...px.values()].join(); const sets = a.stat.sets; seen();
      if (now < 26000 && before === [...px.values()].join()) assert.equal(sets, a.last ?? 0, '像素没变就不调用 setLatLng');
      a.last = sets;
      for (const k of px.keys()) worst = Math.max(worst, a.offBy(k));
    });
    assert.ok(a.stat.wakes <= maxWakes, `${kind} z${zoom} 醒来 ${a.stat.wakes} 次`);
    assert.ok(a.stat.sets <= Math.ceil(100 / mPerPx(zoom)) + Math.ceil(290 / mPerPx(zoom)) + 2);
    assert.ok(worst <= 1, `误差 ${worst} px`);
    assert.equal(a.ctx.markers.get('v2').m.ll[1], a.ctx.markers.get('v2').v.lon, '停在精确终点');
    assert.equal(a.timers.size, 0, '走完就停');
  }
});

test('页面隐藏时不走步，回到前台立即补上位置', () => {
  const a = app({ zoom: 15 });
  a.refresh([0]); a.refresh([290]); a.run(1000);
  a.document.hidden = true; a.fire('visibilitychange');
  const { wakes } = a.stat; a.run(8000);
  assert.equal(a.stat.wakes, wakes);
  assert.ok(a.offBy('v0') > 10);
  a.document.hidden = false; a.fire('visibilitychange'); a.run(0);
  assert.equal(a.offBy('v0'), 0);
  a.run(20000); assert.equal(a.timers.size, 0);
});

test('放大后马上按新级别走步；缩放动画期间不动车标', () => {
  const a = app({ zoom: 10 });
  a.refresh([0]); a.refresh([290]); a.run(100);
  const [, x] = a.ctx.posOf('v0', a.ctx.markers.get('v0').v);
  a.fire('zoomstart'); assert.equal(a.ctx.markers.get('v0').m.ll[1], x, '缩放开始时对准精确位置');
  a.stat.sets = 0; a.map._animatingZoom = true; a.run(5000); assert.equal(a.stat.sets, 0);
  a.map._animatingZoom = false; a.map.zoom = 16; a.fire('zoomend');
  a.run(200); assert.ok(a.stat.sets >= 2, 'zoomend 后 200ms 内已恢复走步');
});

test('跟随时保持最短步长；减弱动态效果时不启动循环', () => {
  const a = app({ zoom: 14 }); a.refresh([0]); a.ctx.selected = { follow: true }; a.refresh([290]); a.run(1000);
  assert.ok(a.stat.wakes >= 19 && a.stat.wakes <= 21, String(a.stat.wakes));
  const b = app({ reduced: true }); b.refresh([0]); b.refresh([290]); b.run(20000);
  assert.equal(b.stat.wakes, 0);
});
