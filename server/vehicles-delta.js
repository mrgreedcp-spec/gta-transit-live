// 车辆增量：只发和客户端手上那份的差别。这里只管一个机构的「旧列表 -> 新列表」，前端 public/app.js 的 unpackVehicles 照着还原，两边必须一起改。
// 数值无损：还原出来和完整回答逐字段相等。预测不出来的字段一律原样放进 x，所以认错车只会多发几个字节，不会画错。
export const NUM = ['lat', 'lon', 'bearing', 'ts', 'delaySec'];
// 坐标按整数步长发差值。GTFS-RT 的坐标是 float32，在多伦多正好是 1/2^18、1/2^17 度的整数倍（约 0.4、0.6 米）；GO 是十进制小数
const UNIT = [2 ** 18, 2 ** 17], GO_UNIT = [1e6, 1e6];

// k：[从旧列表第几辆开始, 连续几辆, ...]，-1 = 新车，连起来就是新列表的顺序
// n：新车的 [id, label（0 = 和 id 相同）, tripId, 线路在 l 里的下标]，按列放；l：线路号、颜色、终点站等，同一方向的车共用一份
// d：NUM 每个字段一列，每辆车一个差值（老车和旧值比，新车和前一辆新车比），null = 没有值；x：[第几辆, 要改的字段]
export function packVehicles(agency, old, list) {
  const u = agency === 'go' ? GO_UNIT : UNIT, at = new Map(old.map((v, i) => [v.id, i])), lines = new Map();
  const k = [], l = [], n = [[], [], [], []], d = NUM.map(() => []), x = [];
  let next = -1, prev = {};
  list.forEach((v, i) => {
    const from = at.get(v.id) ?? -1;
    if (k.length && from === next) k[k.length - 1]++; else k.push(from, 1);
    next = from < 0 ? -1 : from + 1;
    let row = old[from];
    if (!row) {
      const { agency: _, id, label, tripId, lat, lon, bearing, ts, delaySec, ...line } = v, key = JSON.stringify(line);
      if (!lines.has(key)) { lines.set(key, l.length); l.push(line); }
      [id, label === id ? 0 : label, tripId, lines.get(key)].forEach((c, j) => n[j].push(c));
      row = { agency, id, label, tripId, ...line };
      for (const f of NUM) row[f] = prev[f];
    }
    const got = { ...row };
    NUM.forEach((f, j) => {
      const b = row[f] ?? 0, m = u[j], c = v[f] == null ? null : m ? Math.round(v[f] * m) - Math.round(b * m) : v[f] - b;
      d[j].push(c);
      got[f] = c === null ? null : c && m ? Math.round(v[f] * m) / m : b + c;
    });
    if (from < 0) prev = got;
    let fix;
    for (const f in v) if (got[f] !== v[f]) (fix ??= {})[f] = v[f] ?? null;
    if (fix) x.push([i, fix]);
  });
  return { a: agency, u, k, l, n, d, x };
}
