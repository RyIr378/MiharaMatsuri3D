// Crowd simulation on the real walking network (pure JS; runs in a Web Worker and in Node for tests).
//
// Model (all numbers in metres, seconds, people):
//  - The network is the 国土地理院 road centreline graph. Each edge has a length and a walkable width.
//  - One dot ("agent") stands for P people. Density on an edge = people on it / (length x walkable width).
//  - Walking speed falls with density (Weidmann 1993: v = 1.34 (1 - exp(-1.913 (1/rho - 1/5.4))) m/s).
//  - Nobody enters an edge that is already at jam density (RHO_JAM); they wait at the end of their edge,
//    so queues spill back along the street as they do in reality.
//  - Route choice: every ROUTE_EVERY seconds a shortest-time tree towards every destination is rebuilt with
//    the current densities, closures, one-way arrows and guidance (prefer) factors.
//  - Guards (警備員) have one of three roles and only act within GUARD.R metres of where they stand
//    (all numbers are assumptions = 想定, listed in GUARD below and shown on screen as such):
//      flow  (流れの整理)  : splits a two-way crowd into lanes: no counter-flow slowdown, but one person can
//                            only organise about GUARD.FLOW_W metres of street width; keeps people from standing.
//      hold  (せき止め)    : does not let people into a street above GUARD.HOLD_AT 人/㎡. The waiting crowd stays
//                            on the streets behind (it is counted), at most GUARD.HOLD_CAP people per guard, and
//                            nobody waits longer than GUARD.HOLD_PATIENCE s: beyond that people push past.
//      guide (迂回の案内)  : tells passers-by which way to go (GUARD.GUIDE_PER_MIN people a minute at most);
//                            GUARD.GUIDE_COMPLY of them follow the guided routes.
//  - Arrows (誘導の道順) are guidance, not walls: people who pass near them (signs, GUARD.SIGN_R m) follow
//    them with GUARD.SIGN_COMPLY probability. Only where a guard stands near the arrow (GUARD.STAFF_R m) is the
//    one-way enforced for everyone. People who follow guidance use a second route tree that knows the arrows and
//    avoids crowded and held streets; everybody else uses their own route tree.
//  - Costs of the measures are counted: people held back (人・分), all waiting to get into full streets, metres
//    walked beyond the shortest way (遠回り), people who pushed past a guard, people who followed guidance.
//  - Trains: people bound for the station queue on the approach streets and leave at the station's capacity.
//  - Every simulated minute the density and the people stepping onto each edge are recorded (histD / histE),
//    for the 「この場所のデータ」 panel. clone() copies a running simulation (used by the optimizer in learn.js).
export const P = 8;                    // people per dot
export const V0 = 1.34;                // free walking speed m/s
export const RHO_MAX = 5.4;            // density at which walking stops
export const RHO_JAM = 3.8;            // people do not step into a street this full...
export const RHO_PUSH = 5.0;           // ...unless they have been held up for PUSH_AFTER s; then they push in (危険の芽)
const PUSH_AFTER = 90;
export const LOS = [1, 2, 3.5, 5];     // すいている / ややこんでいる / こんでいる / 危険 / とても危険
export const DANGER = 4;               // 危険（人/㎡）: 群衆事故の目安（Fruin LOS F は約 2.2 人/㎡ 超、事故は 5〜6 人/㎡ 超）
// 警備員と案内の想定（現場の目安。画面には「想定」として出す）
export const GUARD = {
  R: 15,               // 1人が目と声で受け持てる範囲（m）
  HOLD_AT: 3.2,        // せき止め: この密度（人/㎡）を超えた道へは入れない
  HOLD_CAP: 200,       // せき止め: 1人で待たせておける人数。これを超えると押し切られる
  HOLD_PATIENCE: 300,  // せき止め: 5分待たされた人は押して入る
  FLOW_W: 8,           // 流れの整理: 1人で左右の通行に分けられる道幅（m）
  GUIDE_PER_MIN: 120,  // 迂回の案内: 1人が1分に声をかけられる人数
  GUIDE_COMPLY: 0.85,  // 迂回の案内: 声をかけられて従う人の割合
  SIGN_COMPLY: 0.6,    // 矢印（看板）だけ: 気づいて従う人の割合
  SIGN_R: 25,          // 矢印（看板）が目に入る距離（m）
  STAFF_R: 30,         // 一方通行を全員に守らせるには、この距離に警備員が必要（m）
};
export const ROLES = ['flow', 'hold', 'guide'];
export const ROLE_NAME = { flow: '流れの整理', hold: 'せき止め', guide: '迂回の案内' };
export const GUARD_R = GUARD.R;
const ROUTE_EVERY = 30, GUIDE_BURST = GUARD.GUIDE_PER_MIN / 60 * 20;
const frac = (v) => v - Math.floor(v);
// shortest walking distance (metres, no crowd) from every node to each destination; per scenario, computed once
const LEN_CACHE = new WeakMap();
function lengthTrees(net, sc, dests) {
  if (LEN_CACHE.has(sc)) return LEN_CACHE.get(sc);
  const out = dests.map((D) => {
    const dist = new Float64Array(net.nN).fill(Infinity), heap = [];
    const push = (k, v) => { heap.push([k, v]); let i = heap.length - 1; while (i > 0) { const q = (i - 1) >> 1; if (heap[q][0] <= k) break; [heap[i], heap[q]] = [heap[q], heap[i]]; i = q; } };
    const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { let c = 2 * i + 1; if (c >= heap.length) break; if (c + 1 < heap.length && heap[c + 1][0] < heap[c][0]) c++; if (heap[c][0] >= heap[i][0]) break; [heap[i], heap[c]] = [heap[c], heap[i]]; i = c; } } return top; };
    for (const s of D.nodes) { dist[s] = 0; push(0, s); }
    while (heap.length) {
      const [du, u] = pop(); if (du > dist[u]) continue;
      const o = net.out[u];
      for (let j = 0; j < o.length; j += 2) { const e = o[j], v = o[j + 1] > 0 ? net.eb[e] : net.ea[e], nd = du + net.len[e]; if (nd < dist[v]) { dist[v] = nd; push(nd, v); } }
    }
    return dist;
  });
  LEN_CACHE.set(sc, out); return out;
}

export function speedAt(rho) {
  if (rho < 0.5) return V0;
  if (rho >= RHO_MAX - 0.05) return 0.06;
  return Math.max(0.06, V0 * (1 - Math.exp(-1.913 * (1 / rho - 1 / RHO_MAX))));
}

// ------------------------------------------------------------------ network
export class Net {
  constructor(city) {
    const g = city.graph;
    this.nN = g.nodes.length / 2;
    this.nx = new Float64Array(this.nN); this.ny = new Float64Array(this.nN);
    for (let i = 0; i < this.nN; i++) { this.nx[i] = g.nodes[2 * i] / 10; this.ny[i] = g.nodes[2 * i + 1] / 10; }
    const E = g.edges.length; this.nE = E;
    this.ea = new Int32Array(E); this.eb = new Int32Array(E); this.len = new Float64Array(E); this.w = new Float64Array(E);
    this.src = new Uint8Array(E); this.rank = new Uint8Array(E); this.ctg = new Uint8Array(E); this.lv = new Uint8Array(E);
    this.geom = []; this.cum = []; this.mx = new Float64Array(E); this.my = new Float64Array(E);
    this.out = Array.from({ length: this.nN }, () => []);     // [edge, dir] pairs leaving a node
    for (let e = 0; e < E; e++) {
      const [a, b, len, w, src, rank, ctg, lv, gm] = g.edges[e];
      this.ea[e] = a; this.eb[e] = b; this.len[e] = Math.max(1, len / 10); this.w[e] = w / 10;
      this.src[e] = src; this.rank[e] = rank; this.ctg[e] = ctg; this.lv[e] = lv;
      const pts = [[this.nx[a], this.ny[a]]]; for (let i = 0; i < gm.length; i += 2) pts.push([gm[i] / 10, gm[i + 1] / 10]); pts.push([this.nx[b], this.ny[b]]);
      const cum = [0]; for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
      this.geom.push(pts); this.cum.push(cum);
      const half = cum[cum.length - 1] / 2; const [mx, my] = this.pointAt(e, half); this.mx[e] = mx; this.my[e] = my;
      this.out[a].push(e, 1); this.out[b].push(e, -1);
    }
    // the same adjacency packed into typed arrays for the route search (same order as this.out):
    // for each node u, entries j in [oS[u], oS[u+1]) give the node at the other end (oV) and the walker's
    // step from there to u packed as edge*2 + (1 if it walks b->a), which is also the index into a cost table
    this.oS = new Int32Array(this.nN + 1); this.oV = new Int32Array(2 * E); this.oP = new Int32Array(2 * E);
    for (let u = 0, j = 0; u < this.nN; u++) {
      this.oS[u] = j; const o = this.out[u];
      for (let i = 0; i < o.length; i += 2, j++) { const e = o[i], d = o[i + 1]; this.oV[j] = d > 0 ? this.eb[e] : this.ea[e]; this.oP[j] = e * 2 + (d > 0 ? 1 : 0); }
      this.oS[u + 1] = j;
    }
  }
  // point at distance d from node a along the edge's polyline, plus the unit direction
  pointAt(e, d, outDir) {
    const pts = this.geom[e], cum = this.cum[e], L = cum[cum.length - 1];
    d = Math.max(0, Math.min(L, d * L / this.len[e]));
    let i = 1; while (i < cum.length - 1 && cum[i] < d) i++;
    const t = (d - cum[i - 1]) / Math.max(1e-6, cum[i] - cum[i - 1]);
    const x = pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t, y = pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t;
    if (outDir) { const l = Math.max(1e-6, cum[i] - cum[i - 1]); outDir[0] = (pts[i][0] - pts[i - 1][0]) / l; outDir[1] = (pts[i][1] - pts[i - 1][1]) / l; }
    return [x, y];
  }
  nearestNode(x, y) { let bi = 0, bd = Infinity; for (let i = 0; i < this.nN; i++) { const d = (this.nx[i] - x) ** 2 + (this.ny[i] - y) ** 2; if (d < bd) { bd = d; bi = i; } } return bi; }
  nearestEdge(x, y, maxD = Infinity) {
    let best = -1, bd = maxD * maxD;
    for (let e = 0; e < this.nE; e++) {
      const pts = this.geom[e];
      for (let i = 1; i < pts.length; i++) {
        const [ax, ay] = pts[i - 1], [bx, by] = pts[i], dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy || 1;
        const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L2)), d = (ax + dx * t - x) ** 2 + (ay + dy * t - y) ** 2;
        if (d < bd) { bd = d; best = e; }
      }
    }
    return best;
  }
  edgesWithin(x, y, r) { const o = []; for (let e = 0; e < this.nE; e++) if (Math.hypot(this.mx[e] - x, this.my[e] - y) < r + this.len[e] / 2) o.push(e); return o; }
}

// ------------------------------------------------------------------ simulation
export class Sim {
  // opts.seed: start value of the random numbers (default 1234567, as before; also settable as sim.seed);
  // opts.history: false skips the per-minute record of every street (used by the optimizer's short runs).
  // Every field is created here, always in the same order, and clone() goes through this constructor too:
  // then all Sim objects share one hidden class and step() stays fast (otherwise it runs ~2x slower).
  constructor(net, scenario, plan = {}, opts = {}) {
    if (opts.copyOf) { this.copyFrom(opts.copyOf, opts); return; }
    this.net = net; this.sc = scenario; const E = net.nE;
    this.t = scenario.start; this.dt = 2; this.routeEvery = ROUTE_EVERY;   // the optimizer's quick runs may use dt 3 s / routes every 60 s
    this.seed = opts.seed != null ? opts.seed : 1234567;
    this.scale = opts.scale || 1;   // visitors x scale (the check with more / fewer visitors than expected)
    // edge state
    this.wEff = new Float64Array(E); this.closed = new Uint8Array(E); this.oneway = new Int8Array(E); this.prefer = new Float64Array(E).fill(1);
    this.guarded = new Uint8Array(E); this.noStand = new Uint8Array(E); this.stallW = new Float64Array(E); this.carFree = new Uint8Array(E);
    // guards and guidance (see GUARD): which guard holds / guides on each edge, how much of the width is organised,
    // where a one-way is staffed, where arrows can be seen, the guided route's one-ways
    this.holdOf = new Int16Array(E); this.guideOf = new Int16Array(E); this.flowCover = new Float32Array(E);
    this.staffed = new Uint8Array(E); this.signE = new Uint8Array(E); this.owG = new Int8Array(E);
    this.arrowList = []; this.arrowNear = []; this.gRole = []; this.needG = false;
    this.gHeld = null; this.gHeldPrev = null; this.gHeldMax = null; this.gBreak = null; this.gInformed = null; this.gMissed = null; this.gBudget = null;
    this.people = new Float64Array(E); this.dens = new Float64Array(E); this.flowDir = new Float64Array(2 * E);
    this.peak = new Float64Array(E); this.peakT = new Float64Array(E); this.overT = new Float64Array(E); this.entries = new Float64Array(E);
    this.dangerE = new Float64Array(E);   // person-seconds spent at >= DANGER on each edge
    // per-minute history of every edge: density x 100 and people who stepped onto it in that minute
    const hist = opts.history !== false, M = hist ? Math.ceil((scenario.end - scenario.start) / 60) + 2 : 0;
    this.histN = 0; this.histM = M;
    this.histT = hist ? new Float64Array(M) : null; this.histD = hist ? new Uint16Array(M * E) : null;
    this.histE = hist ? new Uint16Array(M * E) : null; this.entPrev = hist ? new Float64Array(E) : null;
    this.views = {};   // name -> { cap, use, list }
    this.baseW = null;
    this.applyScenario(); this.applyPlan(plan);
    // agents (structure of arrays)
    const N = scenario.maxAgents || 14000; this.N = N; this.n = 0;
    this.aEdge = new Int32Array(N); this.aDir = new Int8Array(N); this.aS = new Float64Array(N); this.aV = new Float32Array(N);
    this.aState = new Uint8Array(N); this.aUntil = new Float64Array(N); this.aPlan = new Int32Array(N); this.aStep = new Uint8Array(N);
    this.aDest = new Int32Array(N); this.aWait = new Float32Array(N); this.aLat = new Float32Array(N); this.aBorn = new Float64Array(N); this.aKind = new Uint8Array(N); this.aView = new Int8Array(N).fill(-1);
    // guidance: 0 not told yet, 1 follows the guided routes, 2 was told but walks their own way; aU: how ready to follow (0..1)
    this.aGuided = new Uint8Array(N); this.aU = new Float32Array(N); this.aWalk = new Float32Array(N); this.aShort = new Float32Array(N);
    this.viewNames = Object.keys(this.views);
    this.free = [];
    // destinations: each is a set of nodes; routing tree per destination
    this.dests = scenario.dests.map((d) => ({ ...d, nodes: new Set(d.nodes) }));
    this.next = this.dests.map(() => new Int32Array(net.nN).fill(-1));   // packed edge*2 + (dir>0?0:1)
    this.distTo = this.dests.map(() => new Float64Array(net.nN));
    this.distG = this.dests.map(() => new Float64Array(net.nN)); this.routedG = new Uint8Array(this.dests.length);   // guided route tree
    this.distLen = lengthTrees(net, scenario, this.dests);
    this.lastRoute = -1e9;
    this.queue = []; this.boardAcc = 0; this.spawnAcc = new Map(); this.pending = [];
    this.metrics = { dangerPS: 0, maxDens: 0, maxDensT: 0, arrivedHome: 0, tripTime: 0, tripN: 0, egressDone: null, stationWaitMax: 0, peakPeople: 0, stuck: 0,
      waitPS: 0, holdPS: 0, holdBreak: 0, guided: 0, walkM: 0, shortM: 0, shortN: 0 };
    this.series = [];  // every 60 s: [t, people, danger people, max density, station queue]
    this.countEdges = (scenario.counts || []).map((c) => c.edge);
    this.atNode = new Int32Array(N); this.routedOnce = new Uint8Array(this.dests.length);
    this._cand = null; this._rcost = null; this._gcost = null; this._heap = null;   // scratch space of route() and chooseNext()
  }
  applyScenario() {
    const { net, sc } = this;
    for (let e = 0; e < net.nE; e++) {
      const w = net.w[e];
      // walkable width: car-free streets use the whole road, otherwise sidewalks / road shoulders
      this.carFree[e] = sc.carFree?.has(e) ? 1 : 0;
      this.wEff[e] = this.carFree[e] ? w : w <= 5 ? w * 0.75 : Math.min(w * 0.36, 7);
    }
    for (const [e, cut] of sc.stalls || []) { this.stallW[e] = cut; }
    for (let e = 0; e < net.nE; e++) this.wEff[e] = Math.max(1.0, this.wEff[e] - this.stallW[e]);
    for (const [name, arr] of Object.entries(sc.viewing || {})) { const cap = new Float64Array(net.nE); for (const [e, c] of arr) cap[e] = c; this.views[name] = { cap, use: new Float64Array(net.nE), list: arr.map(([e]) => e) }; }
    this.scW = Float64Array.from(this.wEff); this.baseW = Float64Array.from(this.wEff);
  }
  applyPlan(plan) {
    const { net } = this, E = net.nE;
    this.closed.fill(0); this.oneway.fill(0); this.owG.fill(0); this.prefer.fill(1); this.guarded.fill(0); this.noStand.fill(0);
    this.holdOf.fill(-1); this.guideOf.fill(-1); this.flowCover.fill(0); this.staffed.fill(0); this.signE.fill(0);
    for (const e of plan.closed || []) this.closed[e] = 1;
    // 歩行者に開放（車を止めて道全体を歩けるようにする）
    this.wEff.set(this.scW); this.baseW.set(this.scW); this._dancing = undefined;
    for (const e of plan.open || []) { this.wEff[e] = Math.max(1, net.w[e] - this.stallW[e]); this.baseW[e] = this.wEff[e]; }
    this.arrowList = plan.arrows || [];   // [edge, dir, fromTime?, toTime?]
    this.arrowNear = this.arrowList.map(([e]) => net.edgesWithin(net.mx[e], net.my[e], GUARD.SIGN_R));
    const G = plan.guards || [], n = G.length;
    this.gRole = G.map((g) => (ROLES.includes(g.role) ? g.role : 'flow'));
    this.gHeld = new Float64Array(n); this.gHeldPrev = new Float64Array(n); this.gHeldMax = new Float64Array(n);
    this.gBreak = new Float64Array(n); this.gInformed = new Float64Array(n); this.gMissed = new Float64Array(n); this.gBudget = new Float64Array(n).fill(GUIDE_BURST);
    const nearD = new Float64Array(2 * E).fill(Infinity), nFlow = new Uint8Array(E);
    G.forEach((g, k) => {
      for (const e of net.edgesWithin(g.x, g.y, GUARD.STAFF_R)) this.staffed[e] = 1;
      const role = this.gRole[k];
      for (const e of net.edgesWithin(g.x, g.y, GUARD.R)) {
        this.guarded[e] = 1; this.noStand[e] = 1;
        const d = Math.hypot(net.mx[e] - g.x, net.my[e] - g.y);
        if (role === 'flow') nFlow[e]++;
        else if (role === 'hold') { if (d < nearD[2 * e]) { nearD[2 * e] = d; this.holdOf[e] = k; } }
        else if (d < nearD[2 * e + 1]) { nearD[2 * e + 1] = d; this.guideOf[e] = k; }
      }
    });
    for (let e = 0; e < E; e++) if (nFlow[e]) this.flowCover[e] = Math.min(1, nFlow[e] * GUARD.FLOW_W / Math.max(1, this.wEff[e]));
    this.needG = this.arrowList.length > 0 || this.gRole.includes('guide');   // anyone who can be told the way?
    this.plan = plan; this.lastRoute = -1e9;
  }
  area(e) { return Math.max(8, this.net.len[e]) * this.wEff[e]; }   // short stubs are measured over 8 m so one dot is not a spike
  // -------------------------------------------------------------- routing
  // seconds to walk edge e in direction dir as planned. g: the guided route (knows the arrows; told by the guards
  // where it is crowded or held). Without guidance people do not know the arrows, only one-ways that a guard enforces.
  edgeCost(e, dir, g) {
    if (this.closed[e]) return Infinity;
    const ow = g ? this.owG[e] : this.oneway[e];
    if (ow && ow !== dir) return Infinity;
    const d = this.dens[e];
    let c = this.net.len[e] / speedAt(d);
    if (d >= RHO_JAM) c += 150;              // a full street is a wall for planning
    if (!g) return c;
    if (d >= 2.5) c += 60 + 40 * (d - 2.5);  // guards on the radio: "that street is filling up, go round"
    if (this.holdOf[e] >= 0 && d >= GUARD.HOLD_AT) c += 120;
    return c * this.prefer[e];
  }
  route() {
    const { net } = this, nN = net.nN, E = net.nE, nD = this.dests.length;
    this.oneway.fill(0); this.owG.fill(0); this.prefer.fill(1); this.signE.fill(0);
    for (let a = 0; a < this.arrowList.length; a++) {
      const [e, dir, from, to] = this.arrowList[a];
      if ((from != null && this.t < from) || (to != null && this.t >= to)) continue;
      this.owG[e] = dir; this.prefer[e] = 0.6;
      if (this.staffed[e]) this.oneway[e] = dir;          // a guard stands there: nobody walks against it
      for (const f of this.arrowNear[a]) this.signE[f] = 1;
    }
    const used = new Uint8Array(nD), usedG = new Uint8Array(nD);
    for (let i = 0; i < this.n; i++) if (this.aState[i] !== 9) { used[this.aDest[i]] = 1; if (this.aGuided[i] === 1) usedG[this.aDest[i]] = 1; }
    for (const src of this.sc.sources) for (const p of src.firstPlans || []) used[this.sc.plans[p][0].dest] = 1;
    // the time to walk an edge does not depend on the destination: work it out once per edge and direction
    // (index 2e: a->b, 2e+1: b->a). Same numbers as edgeCost(), only computed 1x instead of once per destination.
    const cost = this._rcost && this._rcost.length === 2 * E ? this._rcost : (this._rcost = new Float64Array(2 * E));
    for (let e = 0; e < E; e++) { cost[2 * e] = this.edgeCost(e, 1, false); cost[2 * e + 1] = this.edgeCost(e, -1, false); }
    for (let k = 0; k < nD; k++) {
      if (!used[k] && this.routedOnce[k]) continue;
      this.routedOnce[k] = 1;
      this.tree(this.dests[k], cost, this.distTo[k], this.next[k]);
    }
    // the guided tree, only for destinations that someone who follows guidance is heading to
    let anyG = false; for (let k = 0; k < nD; k++) { if (!usedG[k]) this.routedG[k] = 0; else anyG = true; }
    if (this.needG && anyG) {
      const cg = this._gcost && this._gcost.length === 2 * E ? this._gcost : (this._gcost = new Float64Array(2 * E));
      for (let e = 0; e < E; e++) { cg[2 * e] = this.edgeCost(e, 1, true); cg[2 * e + 1] = this.edgeCost(e, -1, true); }
      for (let k = 0; k < nD; k++) if (usedG[k]) { this.tree(this.dests[k], cg, this.distG[k], null); this.routedG[k] = 1; }
    }
    this.lastRoute = this.t;
  }
  // reverse Dijkstra: time from every node to destination D over the given edge costs
  tree(D, cost, dist, nxt) {
    const net = this.net, nN = net.nN, E = net.nE;
    // binary heap, written out here because this loop is most of the run time.
    // Every successful relaxation pushes once, so 2E + nN entries are always enough.
    const cap = 2 * E + nN + 16;
    if (!this._heap || this._heap.k.length < cap) this._heap = { k: new Float64Array(cap), v: new Int32Array(cap) };
    const HK = this._heap.k, HV = this._heap.v, oS = net.oS, oV = net.oV, oP = net.oP;
    {
      dist.fill(Infinity); if (nxt) nxt.fill(-1);
      let hn = 0;
      for (const s of D.nodes) {
        dist[s] = 0;
        let i = hn++; while (i > 0) { const p = (i - 1) >> 1; if (HK[p] <= 0) break; HK[i] = HK[p]; HV[i] = HV[p]; i = p; } HK[i] = 0; HV[i] = s;
      }
      while (hn) {
        // pop
        const u = HV[0], du = HK[0]; const lk = HK[--hn], lv = HV[hn];
        let i = 0;
        while (true) { let c = 2 * i + 1; if (c >= hn) break; if (c + 1 < hn && HK[c + 1] < HK[c]) c++; if (HK[c] >= lk) break; HK[i] = HK[c]; HV[i] = HV[c]; i = c; }
        HK[i] = lk; HV[i] = lv;
        if (du > dist[u]) continue;
        // reverse search: the walker moves from v to u
        for (let j = oS[u], je = oS[u + 1]; j < je; j++) {
          const p = oP[j], c = cost[p]; if (c === Infinity) continue;
          const v = oV[j], nd = du + c;
          if (nd < dist[v]) {
            dist[v] = nd; if (nxt) nxt[v] = p;
            let q = hn++; while (q > 0) { const r = (q - 1) >> 1; if (HK[r] <= nd) break; HK[q] = HK[r]; HV[q] = HV[r]; q = r; } HK[q] = nd; HV[q] = v;
          }
        }
      }
    }
  }
  // next edge from node u towards destination k: any edge whose total time is within 12 % (+4 s) of the best,
  // picked per person, so that people spread over parallel streets as they do in reality
  chooseNext(i, u, k) {
    const g = this.aGuided[i] === 1 && this.routedG[k] === 1;
    const net = this.net, dist = g ? this.distG[k] : this.distTo[k], o = net.out[u], du = dist[u]; let best = Infinity;
    const c = this._cand || (this._cand = new Float64Array(64)); let m = 0;
    for (let j = 0; j < o.length; j += 2) {
      const e = o[j], dir = o[j + 1], v = dir > 0 ? net.eb[e] : net.ea[e];
      // only steps that get closer to the destination (no loops), then the near-best ones
      const cost = dist[v] < du - 0.5 ? this.edgeCost(e, dir, g) + dist[v] : Infinity; c[m++] = cost; if (cost < best) best = cost;
    }
    if (best === Infinity) return -1;
    const lim = best + Math.min(25, 4 + best * 0.06); let cnt = 0; for (let j = 0; j < m; j++) if (c[j] <= lim) cnt++;
    let pick = Math.floor((((Math.sin(i * 12.9898 + u * 78.233) * 43758.5453) % 1 + 1) % 1) * cnt);
    for (let j = 0; j < m; j++) if (c[j] <= lim && pick-- === 0) { const e = o[2 * j], dir = o[2 * j + 1]; return e * 2 + (dir > 0 ? 0 : 1); }
    return -1;
  }
  // -------------------------------------------------------------- agents
  spawn(node, plan, kind, slow) {
    const i = this.free.length ? this.free.pop() : this.n < this.N ? this.n++ : -1; if (i < 0) return -1;
    this.aPlan[i] = plan; this.aStep[i] = 0; this.aKind[i] = kind; this.aBorn[i] = this.t; this.aWait[i] = 0;
    this.aV[i] = slow ? 0.55 + this.rand() * 0.2 : 0.8 + this.rand() * 0.45; this.aView[i] = -1; this.aLat[i] = this.rand() * 2 - 1; this.aState[i] = 1; this.aUntil[i] = this.t;
    this.aDest[i] = this.sc.plans[plan][0].dest; this.aEdge[i] = -1; this.aS[i] = 0;
    this.atNode[i] = node; this.aState[i] = 3;   // 3 = at a node, waiting to step onto the first edge
    // readiness to follow guidance: from the random state without drawing from it (runs without measures stay the same)
    this.aGuided[i] = 0; this.aU[i] = frac(Math.sin((this.seed % 100003) * 0.7311 + i * 12.9898) * 43758.5453);
    this.aWalk[i] = 0; this.aShort[i] = this.distLen[this.aDest[i]][node];
    return i;
  }
  rand() { this.seed = (this.seed ?? 1234567) * 1103515245 + 12345 & 0x7fffffff; return this.seed / 0x7fffffff; }
  kill(i) { this.aState[i] = 9; this.aEdge[i] = -1; this.free.push(i); }
  // may person i step onto edge e now? Counts the waiting, and the people a guard holds back or cannot hold.
  mayEnter(i, e) {
    const d = this.dens[e], w = this.aWait[i];
    let ok = !this.closed[e] && d < (w > PUSH_AFTER ? RHO_PUSH : RHO_JAM);
    const g = this.holdOf[e];
    if (ok && g >= 0 && d >= GUARD.HOLD_AT) {
      if (this.gHeld[g] < GUARD.HOLD_CAP && w < GUARD.HOLD_PATIENCE) { ok = false; this.gHeld[g] += P; this.metrics.holdPS += P * this.dt; }
      else { this.gBreak[g] += P; this.metrics.holdBreak += P; }   // the guard cannot hold more / they waited long enough: they push in
    }
    if (!ok) { this.aWait[i] += this.dt; this.metrics.waitPS += P * this.dt; }
    return ok;
  }
  // person i has just stepped onto edge e
  entered(i, e) {
    this.people[e] += P; this.dens[e] = this.people[e] / this.area(e); this.entries[e] += P; this.aWalk[i] += this.net.len[e];
    if (this.aGuided[i] !== 0) return;
    const g = this.guideOf[e];
    if (g >= 0) {
      if (this.gBudget[g] >= P) {   // a guide has time for them
        this.gBudget[g] -= P; this.gInformed[g] += P;
        if (this.aU[i] < GUARD.GUIDE_COMPLY) { this.aGuided[i] = 1; this.metrics.guided += P; } else this.aGuided[i] = 2;
        return;
      }
      this.gMissed[g] += P;
    }
    if (this.signE[e] && this.aU[i] < GUARD.SIGN_COMPLY) { this.aGuided[i] = 1; this.metrics.guided += P; }
  }
  // try to move agent i from node u onto the next edge towards its destination
  stepOn(i, u) {
    const k = this.aDest[i]; const D = this.dests[k];
    if (D.nodes.has(u)) return this.arrive(i, u);
    const p = this.chooseNext(i, u, k); if (p < 0) { this.aWait[i] += this.dt; if (this.aWait[i] > 600) { this.metrics.stuck++; this.kill(i); } return false; }
    const e = p >> 1, dir = (p & 1) ? -1 : 1;
    if (!this.mayEnter(i, e)) return false;
    this.aEdge[i] = e; this.aDir[i] = dir; this.aS[i] = 0; this.aState[i] = 0; this.aWait[i] = 0;
    this.entered(i, e);
    return true;
  }
  arrive(i, node) {
    const plan = this.sc.plans[this.aPlan[i]], st = plan[this.aStep[i]], D = this.dests[st.dest];
    if (D.kind === 'station') { this.aState[i] = 2; this.queue.push(i); return false; }
    if (D.kind === 'home' || D.kind === 'parking' || st.leave) { this.finish(i); return false; }
    // a venue: stand / browse for a while, then the next step of the plan
    this.aStep[i]++; const nx = plan[this.aStep[i]];
    if (!nx) { this.finish(i); return false; }
    this.aDest[i] = nx.dest; this.aState[i] = 1; this.aGuided[i] = 0;   // new destination: earlier guidance no longer applies
    this.aUntil[i] = Math.max(this.t + (st.dwell || 0) * (0.6 + this.rand() * 0.8), st.until || 0);
    // standing viewers occupy a nearby viewing edge, if there is room
    if (st.view && this.aEdge[i] >= 0) { const V = this.views[st.view]; const e = V ? this.pickViewEdge(V, this.aEdge[i]) : -1; if (e >= 0) { this.aEdge[i] = e; this.aS[i] = this.rand() * this.net.len[e]; V.use[e] += P; this.aView[i] = this.viewNames.indexOf(st.view); this.aState[i] = 4; } }
    return false;
  }
  pickViewEdge(V, e0) {
    const net = this.net; let best = -1, bd = Infinity;
    for (const e of V.list) {
      if (this.noStand[e] || this.closed[e] || V.use[e] + P > V.cap[e]) continue;
      const d = Math.hypot(net.mx[e] - net.mx[e0], net.my[e] - net.my[e0]); if (d < bd) { bd = d; best = e; }
    }
    return bd < 400 ? best : -1;
  }
  finish(i) {
    this.metrics.arrivedHome += P; this.metrics.tripTime += (this.t - this.aBorn[i]) * P; this.metrics.tripN += P;
    if (Number.isFinite(this.aShort[i])) { this.metrics.walkM += this.aWalk[i] * P; this.metrics.shortM += this.aShort[i] * P; this.metrics.shortN += P; }
    if (this.aEdge[i] >= 0 && this.aState[i] !== 0) {/* not on edge */}
    this.kill(i);
  }
  // -------------------------------------------------------------- main step
  step() {
    const { net, sc } = this, dt = this.dt, t = this.t;
    if (sc.onTime) sc.onTime(this, t);
    if (t - this.lastRoute >= this.routeEvery) this.route();
    // guards: last step's held crowd (for the HOLD_CAP check), and the guides' time to talk to people
    if (this.gHeld.length) {
      for (let g = 0; g < this.gHeld.length; g++) { const h = this.gHeld[g]; this.gHeldPrev[g] = h; if (h > this.gHeldMax[g]) this.gHeldMax[g] = h; this.gBudget[g] = Math.min(GUIDE_BURST, this.gBudget[g] + GUARD.GUIDE_PER_MIN / 60 * dt); }
      this.gHeld.fill(0);
    }
    // arrivals from the scenario's demand curves
    for (const src of sc.sources) {
      const rate = src.rate(t) * this.scale / P;   // dots per second
      let acc = (this.spawnAcc.get(src) || 0) + rate * dt; let n = Math.floor(acc); acc -= n; this.spawnAcc.set(src, acc);
      while (n-- > 0) { const node = src.nodes[Math.floor(this.rand() * src.nodes.length)]; const plan = src.pickPlan(this.rand()); this.spawn(node, plan, src.kind || 0, this.rand() < (src.slowShare || 0)); }
    }
    // recount people on edges (moving + standing + queued)
    this.people.fill(0); this.flowDir.fill(0);
    for (let i = 0; i < this.n; i++) { const st = this.aState[i]; const e = this.aEdge[i]; if (st === 9 || e < 0) continue; this.people[e] += P; if (st === 0) this.flowDir[2 * e + (this.aDir[i] > 0 ? 0 : 1)] += P; }
    let maxD = 0, danger = 0, total = 0;
    for (let e = 0; e < net.nE; e++) {
      const d = this.people[e] / this.area(e); this.dens[e] = d;
      if (d > this.peak[e]) { this.peak[e] = d; this.peakT[e] = t; }
      if (d >= DANGER) { this.overT[e] += dt; danger += this.people[e]; this.dangerE[e] += this.people[e] * dt; }
      if (d > maxD) maxD = d; total += this.people[e];
    }
    this.metrics.dangerPS += danger * dt;
    if (maxD > this.metrics.maxDens) { this.metrics.maxDens = maxD; this.metrics.maxDensT = t; }
    // move
    for (let i = 0; i < this.n; i++) {
      const st = this.aState[i];
      if (st === 9 || st === 2) continue;
      if (st === 1 || st === 4) {                       // dwelling at a venue
        if (t < this.aUntil[i]) continue;
        if (st === 4 && this.aView[i] >= 0) { this.views[this.viewNames[this.aView[i]]].use[this.aEdge[i]] -= P; this.aView[i] = -1; }
        const e = this.aEdge[i]; const u = e >= 0 ? (this.aDir[i] > 0 ? net.eb[e] : net.ea[e]) : this.atNode[i];
        this.aState[i] = 3; this.atNode[i] = u; if (e >= 0) { this.people[e] -= P; } this.aEdge[i] = -1;
        this.aShort[i] += this.distLen[this.aDest[i]][u];   // the shortest way on from here (viewers may stand a bit away)
      }
      if (this.aState[i] === 3) { this.stepOn(i, this.atNode[i]); continue; }
      // walking along an edge
      const e = this.aEdge[i], L = net.len[e];
      let v = speedAt(this.dens[e]) * this.aV[i];
      const fw = this.flowDir[2 * e], bw = this.flowDir[2 * e + 1], minor = Math.min(fw, bw) / Math.max(1, fw + bw);
      if (minor > 0.2 && this.dens[e] > 1) v *= 0.82 + 0.18 * this.flowCover[e];   // counter-flow friction (less where a guard keeps lanes)
      let s = this.aS[i] + v * dt;
      if (s >= L) {
        const u = this.aDir[i] > 0 ? net.eb[e] : net.ea[e];
        this.aS[i] = L;
        // leave this edge only if the next one accepts us
        const k = this.aDest[i];
        if (this.dests[k].nodes.has(u)) { this.people[e] -= P; this.aEdge[i] = -1; this.atNode[i] = u; this.arriveOrQueue(i, u, e); continue; }
        const p = this.chooseNext(i, u, k);
        if (p < 0) { this.aWait[i] += dt; continue; }
        const ne = p >> 1;
        if (!this.mayEnter(i, ne)) continue;
        this.people[e] -= P; this.dens[e] = this.people[e] / this.area(e);
        this.aEdge[i] = ne; this.aDir[i] = (p & 1) ? -1 : 1; this.aS[i] = Math.min(s - L, net.len[ne] * 0.5); this.aWait[i] = 0;
        this.entered(i, ne);
      } else this.aS[i] = s;
    }
    // trains: the station takes people at its capacity
    const cap = sc.stationCap(t);
    this.boardAcc += cap * dt / P; let nb = Math.floor(this.boardAcc); this.boardAcc -= nb;
    if (!this.queue.length) this.boardAcc = Math.min(this.boardAcc, 1);
    while (nb-- > 0 && this.queue.length) { const i = this.queue.shift(); this.finish(i); }
    this.metrics.stationWaitMax = Math.max(this.metrics.stationWaitMax, this.queue.length * P);
    if (total > this.metrics.peakPeople) this.metrics.peakPeople = total;
    if (Math.floor(t / 60) !== Math.floor((t - dt) / 60)) { this.series.push([t, Math.round(total + this.queue.length * P), Math.round(danger), +maxD.toFixed(2), this.queue.length * P]); this.record(t); }
    this.t += dt;
  }
  // once a simulated minute: density x 100 and the people who stepped onto each edge since the last record
  record(t) {
    if (!this.histD || this.histN >= this.histM) return;
    const E = this.net.nE, o = this.histN * E, D = this.histD, I = this.histE, ent = this.entries, prev = this.entPrev, dens = this.dens;
    for (let e = 0; e < E; e++) {
      const d = Math.round(dens[e] * 100); D[o + e] = d > 65535 ? 65535 : d;
      const n = Math.round(ent[e] - prev[e]); I[o + e] = n > 65535 ? 65535 : n; prev[e] = ent[e];
    }
    this.histT[this.histN++] = t;
  }
  // independent copy of the running simulation (the network, scenario and destinations are shared, read-only).
  // opts.history: false drops the per-minute record (the copy then records nothing).
  clone(opts = {}) { return new Sim(this.net, this.sc, null, { history: opts.history, copyOf: this }); }
  copyFrom(src, opts) {
    const SHARED = new Set(['net', 'sc', 'dests', 'viewNames', 'countEdges', 'scW', 'plan', 'arrowList', 'arrowNear', 'distLen', 'gRole']);
    const SCRATCH = new Set(['_cand', '_rcost', '_gcost', '_heap']);
    const HIST = new Set(['histT', 'histD', 'histE', 'entPrev']), noHist = opts.history === false;
    for (const k of Object.keys(src)) {             // same fields in the same order as the constructor
      const v = src[k];
      if (SCRATCH.has(k) || (HIST.has(k) && noHist)) this[k] = null;
      else if (noHist && (k === 'histN' || k === 'histM')) this[k] = 0;
      else if (SHARED.has(k) || v == null || typeof v !== 'object') this[k] = v;
      else if (ArrayBuffer.isView(v)) this[k] = v.slice();
      else if (k === 'next' || k === 'distTo' || k === 'distG') this[k] = v.map((a) => a.slice());
      else if (k === 'views') { const o = {}; for (const [n, V] of Object.entries(v)) o[n] = { cap: V.cap, use: V.use.slice(), list: V.list }; this[k] = o; }
      else if (k === 'spawnAcc') this[k] = new Map(v);
      else if (k === 'metrics') this[k] = { ...v };
      else if (Array.isArray(v)) this[k] = v.slice();     // free, queue, pending, series (rows are never changed)
      else throw new Error(`Sim.clone: do not know how to copy "${k}"`);
    }
  }
  // station arrival keeps the person standing at the end of their last edge (the queue is physical)
  arriveOrQueue(i, u, lastEdge) {
    const plan = this.sc.plans[this.aPlan[i]], st = plan[this.aStep[i]], D = this.dests[st.dest];
    if (D.kind === 'station') { this.aState[i] = 2; this.aEdge[i] = lastEdge; this.aS[i] = this.net.len[lastEdge] * (0.3 + this.rand() * 0.7); this.queue.push(i); return; }
    this.aEdge[i] = lastEdge; this.arrive(i, u); if (this.aState[i] === 9) return; if (this.aState[i] !== 4) { this.aEdge[i] = -1; this.atNode[i] = u; }
  }
  // positions for drawing: x, y, kind (0 walking, 1 standing, 2 queue)
  positions(out) {
    const net = this.net, dir = [0, 0]; let k = 0;
    for (let i = 0; i < this.n; i++) {
      const st = this.aState[i], e = this.aEdge[i]; if (st === 9 || e < 0) continue;
      const s = this.aDir[i] > 0 ? this.aS[i] : net.len[e] - this.aS[i];
      const [x, y] = net.pointAt(e, s, dir); const off = this.aLat[i] * this.wEff[e] * 0.42;
      out[k++] = x - dir[1] * off; out[k++] = y + dir[0] * off; out[k++] = st === 0 ? 0 : st === 2 ? 2 : 1;
    }
    return k / 3;
  }
  summary() {
    const m = this.metrics, net = this.net;
    const hot = [...Array(net.nE).keys()].filter((e) => this.peak[e] >= 2.5).sort((a, b) => this.peak[b] - this.peak[a]).slice(0, 12)
      .map((e) => ({ edge: e, peak: +this.peak[e].toFixed(2), at: this.peakT[e], over: Math.round(this.overT[e]), x: net.mx[e], y: net.my[e], w: +net.w[e].toFixed(1), wEff: +this.wEff[e].toFixed(1) }));
    return {
      dangerMin: Math.round(m.dangerPS / 60),             // 人・分（危険な密度の中にいた人数 × 分）
      dangerPeakPeople: this.series.reduce((a, s) => Math.max(a, s[2]), 0),
      dangerSpots: [...this.overT].filter((v) => v >= 300).length,   // 5分以上 危険だった区間の数
      maxDens: +m.maxDens.toFixed(2), maxDensT: m.maxDensT, peakPeople: Math.round(m.peakPeople),
      avgTripMin: m.tripN ? +(m.tripTime / m.tripN / 60).toFixed(1) : null, stationWaitMax: Math.round(m.stationWaitMax),
      leftAtEnd: Math.round(this.activeCount() * P), hot,
      counts: this.countEdges.map((e) => Math.round(this.entries[e])),
      // what the measures cost the visitors
      waitMin: Math.round(m.waitPS / 60),        // 人・分: waiting to get into a full street (any reason)
      holdMin: Math.round(m.holdPS / 60),        // 人・分: of which held back by guards
      holdBreak: Math.round(m.holdBreak),        // people who pushed past a guard (too many waiting / waited 5 min)
      guided: Math.round(m.guided),              // people who followed guidance (guards or arrows)
      detourM: m.shortN ? Math.round((m.walkM - m.shortM) / m.shortN) : 0,   // m per person walked beyond the shortest way
      guards: this.gRole.map((role, k) => ({ role, heldMax: Math.round(this.gHeldMax[k]), breaks: Math.round(this.gBreak[k]), informed: Math.round(this.gInformed[k]), missed: Math.round(this.gMissed[k]) })),
      peaks: [...Array(net.nE).keys()].filter((e) => this.peak[e] >= 2).map((e) => [e, +this.peak[e].toFixed(2)]),
    };
  }
  activeCount() { let c = 0; for (let i = 0; i < this.n; i++) if (this.aState[i] !== 9) c++; return c; }
}
