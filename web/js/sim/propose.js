// おまかせ提案: from a run without measures, put a guide (迂回の案内) at the junction next to each place that got
// dangerous, spread the way home over a second route (one-way towards the station only while people go home),
// and put a guide where that route starts, so that people hear about it.
// (Tried on やっさ祭り: guides at the junctions did better than guards on the crowded street itself, and adding
// 流れの整理 guards there as well made it worse: the viewers they move on stand somewhere else.)
import { DANGER } from './core.js';

export function planFromBaseline(net, sc, base, maxGuards = 10) {
  const guards = [], deg = (u) => net.out[u].length / 2;
  for (const h of base.hot) {
    if (h.peak < DANGER - 0.5 && h.over < 120) continue;
    if (guards.some((g) => Math.hypot(g.x - h.x, g.y - h.y) < 60)) continue;
    // the end of the street where more streets meet: that is where people can still choose another way
    const e = h.edge, u = deg(net.ea[e]) >= deg(net.eb[e]) ? net.ea[e] : net.eb[e];
    guards.push({ x: net.nx[u] * 0.85 + h.x * 0.15, y: net.ny[u] * 0.85 + h.y * 0.15, role: 'guide', edge: e, why: `対策なしだと ${h.peak} 人/㎡ まで混む通りの手前で、すいている道へ案内する` });
    if (guards.length >= maxGuards - 1) break;
  }
  const arrows = [];
  const station = sc.dests.findIndex((d) => d.kind === 'station');
  const venue = sc.dests.findIndex((d) => d.id === 'fire' || d.id === 'ichiW');
  if (station >= 0 && venue >= 0) {
    const hotSet = new Set(base.hot.map((h) => h.edge));
    const from = [...sc.dests[venue].nodes], to = new Set(sc.dests[station].nodes);
    let cx = 0, cy = 0; for (const i of from) { cx += net.nx[i]; cy += net.ny[i]; } cx /= from.length; cy /= from.length;
    const s0 = from.reduce((b, i) => (Math.hypot(net.nx[i] - cx, net.ny[i] - cy) < Math.hypot(net.nx[b] - cx, net.ny[b] - cy) ? i : b), from[0]);
    const dist = new Float64Array(net.nN).fill(Infinity), prev = new Int32Array(net.nN).fill(-1); dist[s0] = 0;
    const open = new Set([s0]); let goal = -1;
    while (open.size) {
      let u = -1, du = Infinity; for (const v of open) if (dist[v] < du) { du = dist[v]; u = v; }
      open.delete(u); if (to.has(u)) { goal = u; break; }
      const o = net.out[u];
      for (let i = 0; i < o.length; i += 2) { const e = o[i], v = o[i + 1] > 0 ? net.eb[e] : net.ea[e]; const c = net.len[e] * (hotSet.has(e) ? 6 : 1) / Math.sqrt(Math.max(2, net.w[e])); if (du + c < dist[v]) { dist[v] = du + c; prev[v] = e; open.add(v); } }
    }
    const egress = sc.events.find((ev) => /帰り|店じまい/.test(ev[1]));  // arrows only while people go home
    for (let v = goal; v >= 0 && v !== s0 && prev[v] >= 0;) {
      const e = prev[v], u = net.ea[e] === v ? net.eb[e] : net.ea[e];
      arrows.push([e, net.eb[e] === v ? 1 : -1, egress ? egress[0] : null, null]); v = u;
    }
    // the arrows were collected from the station backwards: the last one is where the way home starts
    if (arrows.length && guards.length < maxGuards) { const e = arrows[arrows.length - 1][0]; guards.push({ x: net.mx[e], y: net.my[e], role: 'guide', why: '帰り道の矢印の入口で、駅への道順を案内する' }); }
  }
  // 歩道しか使えない広い道で混むなら、車を止めて道全体を開放する（警察と相談して決める交通規制）
  const open = new Set();
  for (const h of base.hot) {
    if (h.peak < DANGER - 0.5 || h.w / Math.max(0.5, h.wEff) < 1.8) continue;
    for (let e = 0; e < net.nE; e++) if (Math.hypot(net.mx[e] - h.x, net.my[e] - h.y) < 160 && net.w[e] >= 0.7 * h.w && net.w[e] >= 8) open.add(e);
  }
  return { guards, arrows, closed: [], open: [...open] };
}
