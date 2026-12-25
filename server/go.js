// GO Transit OpenDataAPI（https://api.openmetrolinx.com/OpenDataAPI/Help）
// 免费，但需注册拿 key。key 来源：环境变量 GO_API_KEY，否则读 macOS 钥匙串 go-api-key。
import { execFileSync } from 'node:child_process';
import { errMsg, waitFor, DEAD_MS, AHEAD_MS, SOFT_MS, EARLY_MS } from './fetch.js';
import { routeStyle } from './realtime.js';

const BASE = (process.env.GO_API_BASE || 'https://api.openmetrolinx.com/OpenDataAPI/api/V1').replace(/\/$/, '');
const TTL_MS = 15000;
const KEEP_MS = 60000;   // GO 出错或超时时，上次成功的数据最多再用这么久，之后报错
const MAX_RETRY = 3;     // 不等结果的后台重试，同时最多几个（和批量到站的并发一致）
const AHEAD_STOPS = 3;   // 单站接口（每站一次请求）同时最多给几个站排提前刷新，免得收藏多的人走后多出一大串请求
let KEY;

export function goKey() {
  if (KEY !== undefined) return KEY;
  KEY = process.env.GO_API_KEY || '';
  if (!KEY && process.platform === 'darwin') {
    try { KEY = execFileSync('security', ['find-generic-password', '-s', 'go-api-key', '-w'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); }
    catch { KEY = ''; }
  }
  return KEY;
}

// 允许透传的接口前缀（官方文档全部 V1 分组）
const ALLOWED = /^(Stop|ServiceUpdate|ServiceataGlance|Schedule|Fares|Fleet|Gtfs|UP)\//;

const cache = new Map(); // path -> { at, data, okAt, error, inflight, startedAt, downAt, soft, early, timer }
const status = { lastOkAt: null, lastError: null };
let aliveAt = 0, downAt = 0, retrying = 0, aheadStops = 0; // 整个 GO 最近一次有回应 / 没回应的时刻；正在跑的后台重试数；排了提前刷新的站数

// 记一次失败。这次请求期间 GO 对别的路径有过回应：只算这个路径坏；否则算整个 GO 断了，别的站也不用再等一遍。
function markDown(c) {
  if (aliveAt >= c.startedAt) c.downAt = Date.now(); else downAt = Date.now();
}
const isDown = c => Date.now() - Math.max(c.downAt, downAt > aliveAt ? downAt : 0) < DEAD_MS;

function refresh(path, c, soft = false, early = 0) {
  c.startedAt = Date.now(); c.soft = soft; c.early = early;
  return c.inflight = (async () => {
    try {
      const sep = path.includes('?') ? '&' : '?';
      const r = await fetch(`${BASE}/${path}${sep}key=${encodeURIComponent(goKey())}`,
        { signal: AbortSignal.timeout(12000), headers: { accept: 'application/json' } });
      const j = r.ok ? await r.json() : null;
      aliveAt = Date.now();
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const code = j?.Metadata?.ErrorCode;
      if (code && !['200', '0', ''].includes(String(code))) throw new Error(`GO ${code} ${j.Metadata.ErrorMessage || ''}`.trim());
      c.data = j; c.error = null; c.okAt = status.lastOkAt = Date.now(); c.downAt = 0; status.lastError = null;
    } catch (e) {
      c.error = errMsg(e); status.lastError = c.error; markDown(c);
    } finally {
      c.at = Date.now(); c.inflight = null;
    }
  })();
}

function retry(path, c) {
  if (!c.inflight && retrying < MAX_RETRY) { retrying++; refresh(path, c).finally(() => { retrying--; }); }
}

// 排一次提前刷新（规则见 fetch.js）。断线期间也走后台重试的名额。
function refreshAhead(path, c, stop) {
  if (c.timer) clearTimeout(c.timer);
  else if (stop && aheadStops >= AHEAD_STOPS) return;
  else if (stop) aheadStops++;
  c.timer = setTimeout(() => {
    c.timer = null; if (stop) aheadStops--;
    if (c.inflight || Date.now() - (c.error ? c.at : c.startedAt) < TTL_MS) return;
    if (isDown(c)) retry(path, c); else refresh(path, c, true, EARLY_MS);
  }, AHEAD_MS).unref();
}

// 调 GO API（JSON）。path 例：'Stop/NextService/UN'
// 用户请求最多等 maxWaitMs。没拿到新数据时（超时、报错、刚断过不等）只有一条规则：上次成功的数据不超过 KEEP_MS 就用它，否则抛错。
// strict（推送提醒用）：等到有结果为止，出错就抛错，不用旧数据，不排提前刷新。
// ahead：前端会每 20 秒再来要的数据才设（'list' 车辆列表，'stop' 单站）。
export async function goGet(path, { ttl = TTL_MS, maxWaitMs = 4000, strict = false, ahead = null } = {}) {
  if (!goKey()) throw new Error('no_key');
  if (!ALLOWED.test(path)) throw new Error('path_not_allowed');
  let c = cache.get(path);
  if (!c) cache.set(path, (c = { at: 0, okAt: 0, downAt: 0 }));
  let done = !c.inflight && Date.now() - c.at < ttl + (strict ? 0 : c.early || 0);
  const mine = !done && !c.inflight, soft = !!c.timer;
  if (ahead && !strict && (mine || !c.timer)) refreshAhead(path, c, ahead === 'stop');
  if (!done && strict) {
    await (c.inflight || refresh(path, c));
    done = true;
  } else if (!done && isDown(c)) {
    retry(path, c);
  } else if (!done) {
    if (mine) refresh(path, c, soft);
    if (c.soft && !c.error && Date.now() - c.okAt < SOFT_MS) return c.data;
    done = await waitFor(c.inflight, c.startedAt + maxWaitMs - Date.now());
    if (!done) markDown(c);
  }
  if (done && !c.error) return c.data;
  if (!strict && Date.now() - c.okAt < KEEP_MS) return c.data;
  throw new Error(c.error || 'timeout');
}

export function goStatus() {
  if (!goKey()) return { state: 'no_key', count: 0, error: null };
  if (status.lastError) return { state: status.lastOkAt ? 'stale' : 'error', count: 0, error: status.lastError };
  return { state: status.lastOkAt ? 'ok' : 'idle', count: lastVehicleCount, fetchedAt: status.lastOkAt ? Math.round(status.lastOkAt / 1000) : null };
}

// 新建 Intl.DateTimeFormat 很慢（每辆车都要换算一次时间），所以全局只建一个，并按小时记住时差
const TORONTO = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Toronto', hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const offsets = new Map(); // 整点毫秒 -> 时差毫秒，最多 500 条

// GO 时间是多伦多本地时间字符串 "2026-11-15 10:30:00" → epoch 秒
export function torontoToEpoch(s) {
  if (!s) return null;
  const m = String(s).match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  const asUtc = Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  // 1970 年起时差只在整点变；更早有例外（1895、1919 年），不取整
  const at = asUtc >= 0 ? asUtc - asUtc % 3600000 : asUtc;
  let off = offsets.get(at);
  if (off === undefined) {
    const p = Object.fromEntries(TORONTO.formatToParts(new Date(at)).map(x => [x.type, x.value]));
    off = Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - at;
    if (offsets.size >= 500) offsets.clear();
    offsets.set(at, off);
  }
  return Math.round((asUtc - off) / 1000);
}

const arr = x => Array.isArray(x) ? x : x ? [x] : [];
let lastVehicleCount = 0;

// 列车 + 巴士实时位置（ServiceataGlance）
export async function goVehicles(st) {
  const out = [];
  const errors = [];
  // GO 静态 route_id 形如 "01260426-LW"，按 route_short_name 对上 LineCode
  const byShort = new Map();
  for (const [, r] of st?.routes || []) if (r[0]) byShort.set(r[0], r);
  const kinds = ['Trains', 'Buses'];
  const got = await Promise.allSettled(kinds.map(kind => goGet(`ServiceataGlance/${kind}/All`, { ahead: 'list' })));
  for (const [i, kind] of kinds.entries()) {
    try {
      if (got[i].reason) throw got[i].reason;
      const j = got[i].value;
      for (const t of arr(j?.Trips?.Trip)) {
        if (t.Latitude == null || t.Longitude == null) continue;
        const r = st?.routes.get(t.LineCode) || byShort.get(t.LineCode);
        const style = routeStyle(r, '#3d8c2f');
        out.push({
          agency: 'go', id: `${kind[0]}${t.TripNumber}`, label: t.TripNumber,
          lat: +t.Latitude, lon: +t.Longitude, bearing: t.Course ?? null,
          routeId: t.LineCode, routeShort: t.LineCode, routeLong: r?.[1] || '', routeColor: style.color, textColor: style.text,
          headsign: t.Display || '', dir: t.VariantDir ?? null, tripId: t.TripNumber,
          ts: torontoToEpoch(t.ModifiedDate),
          mode: kind === 'Trains' ? 'train' : 'bus',
          delaySec: t.DelaySeconds ?? null, occupancy: t.OccupancyPercentage ?? null,
          nextStop: t.NextStopCode || null, cars: t.Cars || null,
        });
      }
    } catch (e) { errors.push(`${kind}: ${e.message}`); }
  }
  lastVehicleCount = out.length;
  if (errors.length === 2) throw new Error(errors.join('; '));
  return out;
}

// 某站下一班（Stop/NextService/{StopCode}）
export async function goArrivals(stopCode, opt) {
  const j = await goGet(`Stop/NextService/${encodeURIComponent(stopCode)}`, { ...opt, ahead: 'stop' });
  return arr(j?.NextService?.Lines).map(l => {
    const sched = torontoToEpoch(l.ScheduledDepartureTime);
    const comp = torontoToEpoch(l.ComputedDepartureTime) || sched;
    return {
      routeShort: l.LineCode, headsign: l.DirectionName || l.LineName || '',
      time: comp, delaySec: sched && comp ? comp - sched : null,
      tripId: l.TripNumber, vehicleId: null,
      platform: l.ActualPlatform || l.ScheduledPlatform || null,
      status: l.DepartureStatus || l.Status || null, mode: l.ServiceType === 'T' ? 'train' : l.ServiceType === 'B' ? 'bus' : null,
    };
  }).filter(a => a.time);
}

export async function goUnionDepartures() {
  const j = await goGet('ServiceUpdate/UnionDepartures/All');
  return arr(j?.AllDepartures?.Trip).map(t => ({
    tripId: t.TripNumber, service: t.Service, serviceType: t.ServiceType, platform: t.Platform,
    info: t.Info, time: torontoToEpoch(t.Time), stops: arr(t.Stops).map(s => s.Name),
  }));
}

export async function goAlerts() {
  const j = await goGet('ServiceUpdate/ServiceAlert/All', { ttl: 60000 });
  return arr(j?.Messages?.Message).map(m => ({
    code: m.Code, status: m.Status, posted: torontoToEpoch(m.PostedDateTime),
    subject: m.SubjectEnglish, body: m.BodyEnglish, category: m.Category,
    lines: arr(m.Lines).map(l => l.Code),
  }));
}

export async function goFares(from, to) {
  return goGet(`Fares/${encodeURIComponent(from)}/${encodeURIComponent(to)}`, { ttl: 3600000 });
}
