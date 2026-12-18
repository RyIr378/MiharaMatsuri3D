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
//  - Guards (警備員): within GUARD_R metres they (1) stop new people from entering an edge above GUARD_HOLD
//    density (流入制限), (2) remove the counter-flow slowdown (片側通行の整理), (3) keep viewers from standing there.
//  - Trains: people bound for the station queue on the approach streets and leave at the station's capacity.
export const P = 8;                    // people per dot
export const V0 = 1.34;                // free walking speed m/s
export const RHO_MAX = 5.4;            // density at which walking stops
export const RHO_JAM = 3.8;            // people do not step into a street this full...
export const RHO_PUSH = 5.0;           // ...unless they have been held up for PUSH_AFTER s; then they push in (危険の芽)
const PUSH_AFTER = 90;
export const LOS = [1, 2, 3.5, 5];     // すいている / ややこんでいる / こんでいる / 危険 / とても危険
export const DANGER = 4;               // 危険（人/㎡）: 群衆事故の目安（Fruin LOS F は約 2.2 人/㎡ 超、事故は 5〜6 人/㎡ 超）
const GUARD_R = 22, GUARD_HOLD = 3.2, ROUTE_EVERY = 30;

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

// ------------------------------------------------------------------ binary heap for Dijkstra
class Heap {
  constructor(n) { this.k = new Float64Array(n * 4 + 16); this.v = new Int32Array(n * 4 + 16); this.n = 0; }
  push(key, val) { let i = this.n++; if (i >= this.k.length) { const k = new Float64Array(this.k.length * 2); k.set(this.k); this.k = k; const v = new Int32Array(this.v.length * 2); v.set(this.v); this.v = v; }
    while (i > 0) { const p = (i - 1) >> 1; if (this.k[p] <= key) break; this.k[i] = this.k[p]; this.v[i] = this.v[p]; i = p; } this.k[i] = key; this.v[i] = val; }
  pop() { const top = this.v[0], key = this.k[0]; const k = this.k[--this.n], v = this.v[this.n]; let i = 0;
    while (true) { let c = 2 * i + 1; if (c >= this.n) break; if (c + 1 < this.n && this.k[c + 1] < this.k[c]) c++; if (this.k[c] >= k) break; this.k[i] = this.k[c]; this.v[i] = this.v[c]; i = c; }
    this.k[i] = k; this.v[i] = v; this.lastKey = key; return top; }
}

// ------------------------------------------------------------------ simulation
export class Sim {
  constructor(net, scenario, plan = {}) {
    this.net = net; this.sc = scenario; const E = net.nE;
    this.t = scenario.start; this.dt = 2;
    // edge state
    this.wEff = new Float64Array(E); this.closed = new Uint8Array(E); this.oneway = new Int8Array(E); this.prefer = new Float64Array(E).fill(1);
    this.guarded = new Uint8Array(E); this.noStand = new Uint8Array(E); this.stallW = new Float64Array(E); this.carFree = new Uint8Array(E);
    this.people = new Float64Array(E); this.dens = new Float64Array(E); this.flowDir = new Float64Array(2 * E);
    this.peak = new Float64Array(E); this.peakT = new Float64Array(E); this.overT = new Float64Array(E); this.entries = new Float64Array(E);
    this.views = {};   // name -> { cap, use, list }
    this.baseW = null;
    this.applyScenario(); this.applyPlan(plan);
    // agents (structure of arrays)
    const N = scenario.maxAgents || 14000; this.N = N; this.n = 0;
    this.aEdge = new Int32Array(N); this.aDir = new Int8Array(N); this.aS = new Float64Array(N); this.aV = new Float32Array(N);
    this.aState = new Uint8Array(N); this.aUntil = new Float64Array(N); this.aPlan = new Int32Array(N); this.aStep = new Uint8Array(N);
    this.aDest = new Int32Array(N); this.aWait = new Float32Array(N); this.aLat = new Float32Array(N); this.aBorn = new Float64Array(N); this.aKind = new Uint8Array(N); this.aView = new Int8Array(N).fill(-1);
    this.viewNames = Object.keys(this.views);
    this.free = [];
    // destinations: each is a set of nodes; routing tree per destination
    this.dests = scenario.dests.map((d) => ({ ...d, nodes: new Set(d.nodes) }));
    this.next = this.dests.map(() => new Int32Array(net.nN).fill(-1));   // packed edge*2 + (dir>0?0:1)
    this.distTo = this.dests.map(() => new Float64Array(net.nN));
    this.lastRoute = -1e9;
    this.queue = []; this.boardAcc = 0; this.spawnAcc = new Map(); this.pending = [];
    this.metrics = { dangerPS: 0, maxDens: 0, maxDensT: 0, arrivedHome: 0, tripTime: 0, tripN: 0, egressDone: null, stationWaitMax: 0, peakPeople: 0, stuck: 0 };
    this.series = [];  // every 60 s: [t, people, danger people, max density, station queue]
    this.countEdges = (scenario.counts || []).map((c) => c.edge);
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
    const { net } = this;
    this.closed.fill(0); this.oneway.fill(0); this.prefer.fill(1); this.guarded.fill(0); this.noStand.fill(0);
    for (const e of plan.closed || []) this.closed[e] = 1;
    // 歩行者に開放（車を止めて道全体を歩けるようにする）
    this.wEff.set(this.scW); this.baseW.set(this.scW); this._dancing = undefined;
    for (const e of plan.open || []) { this.wEff[e] = Math.max(1, net.w[e] - this.stallW[e]); this.baseW[e] = this.wEff[e]; }
    this.arrowList = plan.arrows || [];   // [edge, dir, fromTime?, toTime?]
    for (const g of plan.guards || []) {
      for (const e of net.edgesWithin(g.x, g.y, GUARD_R)) { this.guarded[e] = 1; this.noStand[e] = 1; }
    }
    this.plan = plan; this.lastRoute = -1e9;
  }
  area(e) { return Math.max(8, this.net.len[e]) * this.wEff[e]; }   // short stubs are measured over 8 m so one dot is not a spike
  // -------------------------------------------------------------- routing
  edgeCost(e, dir) {
    if (this.closed[e]) return Infinity;
    if (this.oneway[e] && this.oneway[e] !== dir) return Infinity;
    const v = speedAt(this.dens[e]) * (this.guarded[e] ? 1 : 1);
    let c = this.net.len[e] / v;
    if (this.dens[e] >= RHO_JAM) c += 150;              // a full street is a wall for planning
    return c * this.prefer[e];
  }
  route() {
    const { net } = this, nN = net.nN;
    this.oneway.fill(0); this.prefer.fill(1);
    for (const [e, dir, from, to] of this.arrowList) if ((from == null || this.t >= from) && (to == null || this.t < to)) { this.oneway[e] = dir; this.prefer[e] = 0.7; }
    const used = new Uint8Array(this.dests.length);
    for (let i = 0; i < this.n; i++) if (this.aState[i] !== 9) used[this.aDest[i]] = 1;
    for (const src of this.sc.sources) for (const p of src.firstPlans || []) used[this.sc.plans[p][0].dest] = 1;
    for (let k = 0; k < this.dests.length; k++) {
      if (!used[k] && this.routedOnce?.[k]) continue;
      (this.routedOnce ||= new Uint8Array(this.dests.length))[k] = 1;
      const D = this.dests[k];
      const dist = this.distTo[k], nxt = this.next[k]; dist.fill(Infinity); nxt.fill(-1);
      const h = new Heap(nN);
      for (const s of D.nodes) { dist[s] = 0; h.push(0, s); }
      while (h.n) {
        const u = h.pop(); const du = h.lastKey; if (du > dist[u]) continue;
        const o = net.out[u];
        for (let i = 0; i < o.length; i += 2) {
          const e = o[i], dirFromU = o[i + 1];
          // reverse search: the walker moves from v to u along e, i.e. in direction -dirFromU
          const v = dirFromU > 0 ? net.eb[e] : net.ea[e];
          const c = this.edgeCost(e, -dirFromU); if (c === Infinity) continue;
          const nd = du + c; if (nd < dist[v]) { dist[v] = nd; nxt[v] = e * 2 + (-dirFromU > 0 ? 0 : 1); h.push(nd, v); }
        }
      }
    }
    this.lastRoute = this.t;
  }
  // next edge from node u towards destination k: any edge whose total time is within 12 % (+4 s) of the best,
  // picked per person, so that people spread over parallel streets as they do in reality
  chooseNext(i, u, k) {
    const net = this.net, dist = this.distTo[k], o = net.out[u], du = dist[u]; let best = Infinity;
    const c = this._cand || (this._cand = new Float64Array(64)); let m = 0;
    for (let j = 0; j < o.length; j += 2) {
      const e = o[j], dir = o[j + 1], v = dir > 0 ? net.eb[e] : net.ea[e];
      // only steps that get closer to the destination (no loops), then the near-best ones
      const cost = dist[v] < du - 0.5 ? this.edgeCost(e, dir) + dist[v] : Infinity; c[m++] = cost; if (cost < best) best = cost;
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
    this.aDest[i] = this.sc.plans[plan][0].dest; this.aEdge[i] = -1; this.aS[i] = 0; this.atNode = this.atNode || new Int32Array(this.N);
    this.atNode[i] = node; this.aState[i] = 3;   // 3 = at a node, waiting to step onto the first edge
    return i;
  }
  rand() { this.seed = (this.seed ?? 1234567) * 1103515245 + 12345 & 0x7fffffff; return this.seed / 0x7fffffff; }
  kill(i) { this.aState[i] = 9; this.aEdge[i] = -1; this.free.push(i); }
  // try to move agent i from node u onto the next edge towards its destination
  stepOn(i, u) {
    const k = this.aDest[i]; const D = this.dests[k];
    if (D.nodes.has(u)) return this.arrive(i, u);
    const p = this.chooseNext(i, u, k); if (p < 0) { this.aWait[i] += this.dt; if (this.aWait[i] > 600) { this.metrics.stuck++; this.kill(i); } return false; }
    const e = p >> 1, dir = (p & 1) ? -1 : 1;
    const holdAt = this.guarded[e] ? GUARD_HOLD : this.aWait[i] > PUSH_AFTER ? RHO_PUSH : RHO_JAM;
    if (this.dens[e] >= holdAt || this.closed[e]) { this.aWait[i] += this.dt; return false; }
    this.aEdge[i] = e; this.aDir[i] = dir; this.aS[i] = 0; this.aState[i] = 0; this.aWait[i] = 0;
    this.people[e] += P; this.dens[e] = this.people[e] / this.area(e); this.entries[e] += P;
    return true;
  }
  arrive(i, node) {
    const plan = this.sc.plans[this.aPlan[i]], st = plan[this.aStep[i]], D = this.dests[st.dest];
    if (D.kind === 'station') { this.aState[i] = 2; this.queue.push(i); return false; }
    if (D.kind === 'home' || D.kind === 'parking' || st.leave) { this.finish(i); return false; }
    // a venue: stand / browse for a while, then the next step of the plan
    this.aStep[i]++; const nx = plan[this.aStep[i]];
    if (!nx) { this.finish(i); return false; }
    this.aDest[i] = nx.dest; this.aState[i] = 1;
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
    if (this.aEdge[i] >= 0 && this.aState[i] !== 0) {/* not on edge */}
    this.kill(i);
  }
  // -------------------------------------------------------------- main step
  step() {
    const { net, sc } = this, dt = this.dt, t = this.t;
    if (sc.onTime) sc.onTime(this, t);
    if (t - this.lastRoute >= ROUTE_EVERY) this.route();
    // arrivals from the scenario's demand curves
    for (const src of sc.sources) {
      const rate = src.rate(t) / P;            // dots per second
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
      if (d >= DANGER) { this.overT[e] += dt; danger += this.people[e]; }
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
      }
      if (this.aState[i] === 3) { this.stepOn(i, this.atNode[i]); continue; }
      // walking along an edge
      const e = this.aEdge[i], L = net.len[e];
      let v = speedAt(this.dens[e]) * this.aV[i];
      const fw = this.flowDir[2 * e], bw = this.flowDir[2 * e + 1], minor = Math.min(fw, bw) / Math.max(1, fw + bw);
      if (!this.guarded[e] && minor > 0.2 && this.dens[e] > 1) v *= 0.82;      // counter-flow friction
      let s = this.aS[i] + v * dt;
      if (s >= L) {
        const u = this.aDir[i] > 0 ? net.eb[e] : net.ea[e];
        this.aS[i] = L;
        // leave this edge only if the next one accepts us
        const k = this.aDest[i];
        if (this.dests[k].nodes.has(u)) { this.people[e] -= P; this.aEdge[i] = -1; this.atNode[i] = u; this.arriveOrQueue(i, u, e); continue; }
        const p = this.chooseNext(i, u, k);
        if (p < 0) { this.aWait[i] += dt; continue; }
        const ne = p >> 1, hold = this.guarded[ne] ? GUARD_HOLD : this.aWait[i] > PUSH_AFTER ? RHO_PUSH : RHO_JAM;
        if (this.dens[ne] >= hold || this.closed[ne]) { this.aWait[i] += dt; continue; }
        this.people[e] -= P; this.dens[e] = this.people[e] / this.area(e);
        this.aEdge[i] = ne; this.aDir[i] = (p & 1) ? -1 : 1; this.aS[i] = Math.min(s - L, net.len[ne] * 0.5); this.aWait[i] = 0;
        this.people[ne] += P; this.dens[ne] = this.people[ne] / this.area(ne); this.entries[ne] += P;
      } else this.aS[i] = s;
    }
    // trains: the station takes people at its capacity
    const cap = sc.stationCap(t);
    this.boardAcc += cap * dt / P; let nb = Math.floor(this.boardAcc); this.boardAcc -= nb;
    if (!this.queue.length) this.boardAcc = Math.min(this.boardAcc, 1);
    while (nb-- > 0 && this.queue.length) { const i = this.queue.shift(); this.finish(i); }
    this.metrics.stationWaitMax = Math.max(this.metrics.stationWaitMax, this.queue.length * P);
    if (total > this.metrics.peakPeople) this.metrics.peakPeople = total;
    if (Math.floor(t / 60) !== Math.floor((t - dt) / 60)) this.series.push([t, Math.round(total + this.queue.length * P), Math.round(danger), +maxD.toFixed(2), this.queue.length * P]);
    this.t += dt;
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
    };
  }
  activeCount() { let c = 0; for (let i = 0; i < this.n; i++) if (this.aState[i] !== 9) c++; return c; }
}
