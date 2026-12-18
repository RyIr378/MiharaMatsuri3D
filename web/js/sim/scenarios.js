// Festival scenarios for Mihara (三原). Places come from the real map; times, visitor numbers and mode shares
// are assumptions ("想定") that the user can change in the app. Everything a scenario needs is built here from
// the city data, so the same code can be pointed at another town by changing only these definitions.
import { Net } from './core.js';

const H = (h, m = 0) => h * 3600 + m * 60;
export const fmt = (t) => `${Math.floor(t / 3600)}:${String(Math.floor(t / 60) % 60).padStart(2, '0')}`;

// piecewise-linear arrival profile [[hour, weight], ...] -> rate(t) in people/s for a total of `total` people
function profile(points, total, pulse) {
  const P = points.map(([h, w]) => [h * 3600, w]); let area = 0;
  for (let i = 1; i < P.length; i++) area += (P[i][0] - P[i - 1][0]) * (P[i][1] + P[i - 1][1]) / 2;
  const f = (t) => { if (t <= P[0][0] || t >= P[P.length - 1][0]) return 0; let i = 1; while (P[i][0] < t) i++; const a = P[i - 1], b = P[i]; return a[1] + (b[1] - a[1]) * (t - a[0]) / (b[0] - a[0]); };
  return (t) => (total.value * total.share * f(t) / area) * (pulse ? pulse(t) : 1);
}
const trainPulse = (t) => ((t % 900) < 180 ? 5 : 0);   // a train every 15 min, people leave the station in ~3 min

function helpers(net, city) {
  const near = (x, y) => net.nearestNode(x, y);
  const nodesWhere = (f) => { const o = []; for (let i = 0; i < net.nN; i++) if (f(net.nx[i], net.ny[i], i)) o.push(i); return o; };
  const edgesWhere = (f) => { const o = []; for (let e = 0; e < net.nE; e++) if (f(net.mx[e], net.my[e], e)) o.push(e); return o; };
  // shortest path (by length / width^0.7 so that wide streets are preferred) through waypoints
  function course(points) {
    const out = [];
    for (let k = 0; k + 1 < points.length; k++) {
      const s = near(...points[k]), g = near(...points[k + 1]);
      const dist = new Float64Array(net.nN).fill(Infinity), prev = new Int32Array(net.nN).fill(-1); dist[s] = 0;
      const open = new Set([s]);
      while (open.size) {
        let u = -1, du = Infinity; for (const v of open) if (dist[v] < du) { du = dist[v]; u = v; }
        open.delete(u); if (u === g) break;
        const o = net.out[u];
        for (let i = 0; i < o.length; i += 2) { const e = o[i], v = o[i + 1] > 0 ? net.eb[e] : net.ea[e]; const c = net.len[e] / Math.pow(Math.max(2, net.w[e]), 0.7); if (du + c < dist[v]) { dist[v] = du + c; prev[v] = e; open.add(v); } }
      }
      let v = g; const seg = []; while (v !== s && prev[v] >= 0) { const e = prev[v]; seg.push(e); v = net.ea[e] === v ? net.eb[e] : net.ea[e]; }
      out.push(...seg.reverse());
    }
    return [...new Set(out)];
  }
  // edges along the water's edge (quays) for viewing the fireworks
  const waterSegs = [];
  for (const r of city.water) for (let i = 0; i < r.length; i += 2) { const j = (i + 2) % r.length; waterSegs.push([r[i] / 10, r[i + 1] / 10, r[j] / 10, r[j + 1] / 10]); }
  const distWater = (x, y) => { let d = Infinity; for (const [ax, ay, bx, by] of waterSegs) { const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy || 1; const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L2)); d = Math.min(d, Math.hypot(ax + dx * t - x, ay + dy * t - y)); } return d; };
  // residential zones from the 2020 census 250 m meshes (8 directions around the station)
  const zones = Array.from({ length: 8 }, (_, k) => ({ k, pop: 0, old: 0, nodes: [] }));
  for (const [, x0, y0, x1, y1, pop, o65] of city.pop250) {
    const cx = (x0 + x1) / 20, cy = (y0 + y1) / 20; if (Math.hypot(cx, cy) < 120) continue;
    const k = Math.floor(((Math.atan2(cy, cx) + Math.PI) / (2 * Math.PI)) * 8) % 8, z = zones[k];
    z.pop += pop; z.old += o65; const n = near(cx, cy); for (let i = 0; i < Math.max(1, Math.round(pop / 150)); i++) z.nodes.push(n);
  }
  return { near, nodesWhere, edgesWhere, course, distWater, zones: zones.filter((z) => z.pop > 0) };
}

// build the plan table: every (home, pattern) pair is one plan; sources pick a pattern by weight
function plansFor(dests, homes, patterns) {
  const plans = [], index = new Map();
  for (const h of homes) for (const p of patterns) {
    index.set(`${h}|${p.id}`, plans.length);
    plans.push([...p.steps.map((s) => ({ ...s, dest: dests.findIndex((d) => d.id === s.to) })), { dest: dests.findIndex((d) => d.id === h), leave: true }]);
  }
  const picker = (home) => { const ws = patterns.map((p) => p.w), sum = ws.reduce((a, b) => a + b, 0); return (r) => { let acc = 0; for (let i = 0; i < patterns.length; i++) { acc += ws[i] / sum; if (r < acc) return index.get(`${home}|${patterns[i].id}`); } return index.get(`${home}|${patterns[patterns.length - 1].id}`); }; };
  return { plans, picker };
}

function commonDests(net, h) {
  const stationNodes = [h.near(-10, -37), h.near(7, 52)];
  return {
    stationNodes,
    dests: [
      { id: 'station', name: 'JR三原駅', kind: 'station', nodes: stationNodes },
      { id: 'p_enichi', name: '円一町駐車場', kind: 'parking', nodes: [h.near(-477, -518)] },
      { id: 'p_fuji', name: 'フジグラン三原の駐車場', kind: 'parking', nodes: [h.near(-579, -858)] },
      { id: 'p_port', name: '港の臨時駐車場（想定）', kind: 'parking', nodes: [h.near(150, -1000)] },
      ...h.zones.map((z) => ({ id: `home${z.k}`, name: `住宅地（${['西', '南西', '南', '南東', '東', '北東', '北', '北西'][z.k]}）`, kind: 'home', nodes: [...new Set(z.nodes)] })),
    ],
  };
}

function modeSources(h, D, picker, prof, total, shares) {
  const S = [];
  S.push({ name: '電車で来る人', kind: 1, nodes: D.stationNodes, rate: profile(prof, { get value() { return total.value; }, share: shares.train }, trainPulse), pickPlan: picker('station') });
  const parks = [['p_enichi', 0.4], ['p_fuji', 0.3], ['p_port', 0.3]];
  for (const [id, w] of parks) S.push({ name: '車で来る人', kind: 2, nodes: D.dests.find((d) => d.id === id).nodes, rate: profile(prof, { get value() { return total.value; }, share: shares.car * w }), pickPlan: picker(id) });
  const popSum = h.zones.reduce((s, z) => s + z.pop, 0);
  for (const z of h.zones) S.push({ name: '歩いて来る人', kind: 3, nodes: z.nodes, slowShare: z.old / z.pop * 0.6, rate: profile(prof, { get value() { return total.value; }, share: shares.walk * z.pop / popSum }), pickPlan: picker(`home${z.k}`) });
  for (const src of S) { const seen = new Set(); for (let r = 0.001; r < 1; r += 0.05) seen.add(src.pickPlan(r)); src.firstPlans = [...seen]; }
  return S;
}

// ------------------------------------------------------------------ scenarios
export function buildScenarios(city) {
  const net = new Net(city), h = helpers(net, city);
  const counts = city.counts.map((c) => ({ id: c.id, name: c.name, edge: c.edge, x: c.x / 10, y: c.y / 10, weekday: c.weekday, holiday: c.holiday }));

  // ---------------------------------------------------------------- やっさ祭り（最終日・踊りと花火）
  function yassa() {
    const total = { value: 60000 };
    const D = commonDests(net, h);
    const core = (x, y) => x > -430 && x < 330 && y > -430 && y < -30;
    const carFree = new Set(h.edgesWhere((x, y, e) => core(x, y) && net.ctg[e] !== 0));
    const course = h.course([[-330, -105], [-94, -115], [200, -150]]);
    for (const e of course) carFree.add(e);
    const stalls = [...carFree].filter((e) => net.w[e] >= 6 && !course.includes(e)).map((e) => [e, net.w[e] >= 12 ? 5 : 2.5]);
    const fire = h.edgesWhere((x, y, e) => y < -150 && Math.hypot(x, y) < 1100 && h.distWater(x, y) < 30 && net.lv[e] === 0);
    const stallNodes = [...new Set(stalls.flatMap(([e]) => [net.ea[e], net.eb[e]]))];
    const courseNodes = [...new Set(course.flatMap((e) => [net.ea[e], net.eb[e]]))];
    const fireNodes = [...new Set(fire.flatMap((e) => [net.ea[e], net.eb[e]]))];
    D.dests.push(
      { id: 'stalls', name: '露店の通り', kind: 'venue', nodes: stallNodes },
      { id: 'dance', name: 'やっさ踊りのコース', kind: 'venue', nodes: courseNodes },
      { id: 'fire', name: '花火の見物場所（内港の岸壁）', kind: 'venue', nodes: fireNodes },
    );
    const FIRE_END = H(20, 40);
    const patterns = [
      { id: 'full', w: 0.55, steps: [{ to: 'stalls', dwell: 25 * 60 }, { to: 'dance', dwell: 35 * 60, view: 'dance' }, { to: 'fire', until: FIRE_END, view: 'fire' }] },
      { id: 'late', w: 0.25, steps: [{ to: 'stalls', dwell: 15 * 60 }, { to: 'fire', until: FIRE_END, view: 'fire' }] },
      { id: 'early', w: 0.20, steps: [{ to: 'stalls', dwell: 30 * 60 }, { to: 'dance', dwell: 30 * 60, view: 'dance' }] },
    ];
    const homes = D.dests.filter((d) => d.kind === 'station' || d.kind === 'parking' || d.kind === 'home').map((d) => d.id);
    const { plans, picker } = plansFor(D.dests, homes, patterns);
    const prof = [[16, 0.3], [17, 0.8], [18, 1.2], [19, 1.0], [19.75, 0.6], [20.25, 0.15], [20.67, 0]];
    const shares = { train: 0.3, car: 0.3, walk: 0.4 };
    const danceViewCap = course.map((e) => [e, net.len[e] * net.w[e] * 0.55 * 2.5]);
    const fireViewCap = fire.map((e) => [e, net.len[e] * Math.max(2, net.w[e] * (net.ctg[e] === 0 ? 0.36 : 0.9)) * 2.2]);
    return {
      id: 'yassa', name: 'やっさ祭り（最終日・踊りと花火）', short: 'やっさ祭り', season: '8月',
      start: H(16), end: H(23, 30), total, shares,
      events: [[H(16), '露店'], [H(17, 30), 'やっさ踊り'], [H(20), '花火'], [H(20, 40), '帰り始め']],
      note: '会場の配置・時間・人数は、公開情報をもとにした想定です。実際の配置図があれば置きかえられます。',
      dests: D.dests, plans, sources: modeSources(h, D, picker, prof, total, shares),
      carFree, stalls, viewing: { dance: danceViewCap, fire: fireViewCap },
      layers: { course, fire, stalls: stalls.map(([e]) => e), carFree: [...carFree] },
      stationCap: (t) => (t < FIRE_END ? 1.2 : 2.6),
      onTime(sim, t) {                                     // dancers take the middle of the course while dancing
        const dancing = t >= H(17, 30) && t < H(19, 50);
        if (dancing === sim._dancing) return; sim._dancing = dancing;
        for (const e of course) sim.wEff[e] = dancing ? Math.max(1.2, sim.baseW[e] * 0.45) : sim.baseW[e];
      },
      counts, maxAgents: 16000,
    };
  }

  // ---------------------------------------------------------------- 神明市（2月・昼の市）
  function shinmei() {
    const total = { value: 45000 };
    const D = commonDests(net, h);
    const band = (x, y) => y > 60 && y < 270 && x > -900 && x < 140;
    const market = h.edgesWhere((x, y, e) => band(x, y) && net.w[e] >= 3 && net.w[e] < 16 && net.lv[e] === 0 && net.rank[e] !== 9);
    const carFree = new Set(market);
    const stalls = market.map((e) => [e, net.w[e] >= 8 ? 4.5 : 2.5]);
    const west = market.filter((e) => net.mx[e] < -380), east = market.filter((e) => net.mx[e] >= -380);
    const nodesOf = (es) => [...new Set(es.flatMap((e) => [net.ea[e], net.eb[e]]))];
    D.dests.push({ id: 'ichiW', name: '市の通り（西）', kind: 'venue', nodes: nodesOf(west) }, { id: 'ichiE', name: '市の通り（東・駅寄り）', kind: 'venue', nodes: nodesOf(east) });
    const patterns = [
      { id: 'we', w: 0.5, steps: [{ to: 'ichiE', dwell: 40 * 60 }, { to: 'ichiW', dwell: 35 * 60 }] },
      { id: 'ew', w: 0.3, steps: [{ to: 'ichiW', dwell: 40 * 60 }, { to: 'ichiE', dwell: 35 * 60 }] },
      { id: 'short', w: 0.2, steps: [{ to: 'ichiE', dwell: 30 * 60 }] },
    ];
    const homes = D.dests.filter((d) => d.kind !== 'venue').map((d) => d.id);
    const { plans, picker } = plansFor(D.dests, homes, patterns);
    const prof = [[9, 0.4], [10, 1.0], [11, 1.4], [12, 1.4], [13, 1.3], [14, 1.0], [15, 0.7], [16, 0.4], [17, 0.2], [18, 0.05], [18.5, 0]];
    const shares = { train: 0.25, car: 0.35, walk: 0.4 };
    return {
      id: 'shinmei', name: '三原神明市（2月・昼）', short: '神明市', season: '2月',
      start: H(9), end: H(20), total, shares,
      events: [[H(9), '市 開始'], [H(12), '人出の山'], [H(17), '店じまい']],
      note: '露店は駅の北側の通り（本町・西町かいわい）に並ぶ想定です。露店の分だけ道幅をせまくしています。',
      dests: D.dests, plans, sources: modeSources(h, D, picker, prof, total, shares),
      carFree, stalls, viewing: {}, layers: { stalls: market, carFree: market },
      stationCap: () => 1.5, counts, maxAgents: 12000,
    };
  }

  // ---------------------------------------------------------------- ふだんの休日（通行量調査と比べる）
  function holiday() {
    const total = { value: 19500 };     // 16地点の合計が市の調査（休日 R2: 17,871人）に近くなるように合わせた値
    const D = commonDests(net, h);
    D.dests.push(
      { id: 'kiora', name: 'キオラスクエア・駅前の商店街', kind: 'venue', nodes: h.nodesWhere((x, y) => x > -200 && x < 220 && y > -260 && y < -60) },
      { id: 'fuji', name: 'フジグラン三原', kind: 'venue', nodes: [h.near(-579, -858)] },
      { id: 'aeon', name: 'イオン三原（城町）', kind: 'venue', nodes: [h.near(330, -260)] },
      { id: 'honmachi', name: '本町・西町の商店街', kind: 'venue', nodes: h.nodesWhere((x, y) => y > 60 && y < 260 && x > -700 && x < 0) },
      { id: 'teijin', name: '帝人通り・並木通りの商店街', kind: 'venue', nodes: h.nodesWhere((x, y) => counts.some((c) => [8, 9, 10, 11].includes(c.id) && Math.hypot(c.x - x, c.y - y) < 70)) },
    );
    const patterns = [
      { id: 'kiora', w: 0.3, steps: [{ to: 'kiora', dwell: 50 * 60 }] },
      { id: 'teijin', w: 0.3, steps: [{ to: 'teijin', dwell: 30 * 60 }, { to: 'kiora', dwell: 20 * 60 }] },
      { id: 'fuji', w: 0.15, steps: [{ to: 'fuji', dwell: 60 * 60 }] },
      { id: 'aeon', w: 0.15, steps: [{ to: 'aeon', dwell: 60 * 60 }] },
      { id: 'hon', w: 0.1, steps: [{ to: 'honmachi', dwell: 40 * 60 }] },
    ];
    const homes = D.dests.filter((d) => d.kind !== 'venue').map((d) => d.id);
    const { plans, picker } = plansFor(D.dests, homes, patterns);
    const prof = [[8, 0.3], [10, 1.0], [12, 1.1], [14, 1.0], [16, 0.7], [17.5, 0.3], [18.5, 0]];
    const shares = { train: 0.2, car: 0, walk: 0.8 };   // 休日の車の人は店の駐車場に停めるので、通りの歩行者には数えない
    return {
      id: 'holiday', name: 'ふだんの休日（市の通行量調査と比べる）', short: 'ふだんの休日', season: '11月',
      start: H(8), end: H(19), total, shares,
      events: [[H(8), '調査 開始'], [H(19), '調査 終了']],
      note: '三原市が毎年11月に16地点で数えている人数（8〜19時）と、シミュレーションの人数を比べます。',
      dests: D.dests, plans, sources: modeSources(h, D, picker, prof, total, shares),
      carFree: new Set(), stalls: [], viewing: {}, layers: {}, stationCap: () => 1.5, counts, maxAgents: 8000,
    };
  }
  return { net, list: [yassa(), shinmei(), holiday()], helpers: h };
}
