// シミュレーションを重ねて学習し、最適化する（and: 実際に効果が出るか確かめる）
//
// The optimizer is a (1+1) evolution / hill climb over plans a city official would recognise:
// move, add or remove a guard, open a whole street to pedestrians (or give it back to cars), and re-draw the
// one-way arrows of the way home. Each candidate is tried in the simulation and kept only if it scores better.
//
// To make one try fast, the run without measures is saved shortly before the busy period (a "snapshot"),
// and every candidate starts from a copy of it with the plan applied, and runs only to the end of the busy period.
// Each candidate runs on the same 2 random seeds (so that every candidate meets the same crowd), with a 3 s
// time step and routes refreshed every 60 s (see tools/learn-test.mjs for the check against full runs).
import { Sim, GUARD_R, ROLES, ROLE_NAME } from './core.js';
import { planFromBaseline } from './propose.js';
import { placeNamer } from './inspect.js';

// ---------------------------------------------------------------- score (lower is better)
// score = danger person-minutes in the busy window (people standing in >= 4 人/㎡ x minutes, mean over the seeds)
//       + what the plan costs the visitors: WAIT per person-minute of waiting to get into a street (held back by
//         guards or stuck behind a full street), WALK per person-minute walked beyond the shortest way (1.2 m/s),
//         BREAK per person who pushed past a guard who could not hold them (a surge: unsafe in itself)
//       + resources, so that the same safety with fewer people and fewer road changes wins:
export const COST = { guard: 25, open: 2, arrow: 0.3, closed: 2 };   // per guard / per opened edge / per arrow edge / per closed edge
export const VISITOR = { WAIT: 0.05, WALK: 0.05, BREAK: 0.5 };
export function resourceCost(plan) {
  return COST.guard * (plan.guards?.length || 0) + COST.open * (plan.open?.length || 0) + COST.arrow * (plan.arrows?.length || 0) + COST.closed * (plan.closed?.length || 0);
}

export const QUICK = { dt: 3, routeEvery: 60 };   // settings of the short runs inside the optimizer
export const LEAD = 5400;                          // the snapshot is taken this long before the crowd gets dangerous
export const LEARN_SEEDS = [20260801, 20260802];  // fixed, so that scores of different sessions can be compared
export const DEFAULT_SEED = 1234567;              // = Sim's default
export const seedList = (n) => Array.from({ length: n }, (_, k) => (k === 0 ? DEFAULT_SEED : DEFAULT_SEED + 7919 * k));
export const EMPTY = () => ({ guards: [], arrows: [], closed: [], open: [] });
const GUARD_WHY = '計算をくり返して選んだ場所';

// the busy period of a run without measures: from LEAD before danger becomes noticeable (5 % of its peak)
// to 10 min after the last danger, once few people are left
export function busyWindow(sc, run) {
  const ser = run.series; let peakD = 0, peakP = 0;
  for (const s of ser) { peakD = Math.max(peakD, s[2]); peakP = Math.max(peakP, s[1]); }
  if (!peakD) return { t0: sc.start, t1: sc.end };
  const thr = Math.max(Math.min(100, peakD * 0.5), peakD * 0.05);
  const first = ser.find((s) => s[2] >= thr)[0];
  const t0 = Math.max(sc.start, Math.floor((first - LEAD) / 600) * 600);
  let last = 0; for (let i = ser.length - 1; i >= 0; i--) if (ser[i][2] > 0) { last = i; break; }
  let i = last; while (i < ser.length - 1 && ser[i][1] > Math.max(100, peakP * 0.01)) i++;
  return { t0, t1: Math.min(sc.end, ser[i][0] + 600) };
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const pause = () => new Promise((r) => setTimeout(r, 0));
// run sim to time t1, giving the event loop a chance every ~150 ms (messages like 'inspect' or 'learn-stop')
async function runTo(sim, t1, onF, tick = pause, stop) {
  const t0 = sim.t; let last = now(), lastF = -1;
  while (sim.t < t1) {
    sim.step();
    if (now() - last > 150) { last = now(); await tick(); if (stop && stop()) return false; }
    if (onF) { const f = (sim.t - t0) / Math.max(1, t1 - t0); if (f - lastF > 0.02) { lastF = f; onF(f); } }
  }
  return true;
}

// the no-measure simulation at time t0 (default seed, so it is the same crowd as the cached run without measures)
export async function snapshotAt(net, sc, t0, onF, tick) {
  const s = new Sim(net, sc, EMPTY(), { history: false });
  await runTo(s, t0, onF, tick);
  return s;
}

// one seed of one evaluation: the plan from (a copy of) the snapshot to t1.
// danger = person-minutes at >= 4 人/㎡ in the window; hot = danger person-seconds per edge in the window;
// wait / walk = person-minutes waiting / walked beyond the shortest way; pushed = people who pushed past a guard
export async function evaluateSeed(snap, plan, seed, t1, tick, onF) {
  const s = snap.clone({ history: false });
  s.seed = seed; s.dt = QUICK.dt; s.routeEvery = QUICK.routeEvery; s.applyPlan(plan);
  const m0 = { ...s.metrics };
  await runTo(s, t1, onF, tick);
  const E = snap.net.nE, hot = new Float64Array(E), m = s.metrics;
  for (let e = 0; e < E; e++) hot[e] = s.dangerE[e] - snap.dangerE[e];
  return { danger: (m.dangerPS - m0.dangerPS) / 60, hot, wait: (m.waitPS - m0.waitPS) / 60, walk: (m.walkM - m.shortM - m0.walkM + m0.shortM) / 72, pushed: m.holdBreak - m0.holdBreak };
}
// the mean over the seeds, plus the cost to the visitors and the resources -> score
export function combine(results, plan) {
  const n = results.length, hot = new Float64Array(results[0].hot.length); let danger = 0, wait = 0, walk = 0, pushed = 0;
  for (const r of results) { danger += r.danger / n; wait += (r.wait || 0) / n; walk += (r.walk || 0) / n; pushed += (r.pushed || 0) / n; for (let e = 0; e < hot.length; e++) hot[e] += r.hot[e] / n; }
  const cost = resourceCost(plan), visitors = VISITOR.WAIT * wait + VISITOR.WALK * walk + VISITOR.BREAK * pushed;
  return { danger, cost, visitors, wait, walk, pushed, score: danger + visitors + cost, hot, per: results.map((r) => r.danger) };
}
// evaluator = { prepare(t0, onF, tick), run(plan, seeds, t1, tick) }. This one runs the seeds one after another
// in this thread; the worker can pass one that runs them side by side in helper workers (pool.js).
export function inlineEvaluator(net, sc) {
  const ev = {
    snap: null,
    async prepare(t0, onF, tick) { ev.snap = await snapshotAt(net, sc, t0, onF, tick); },
    async run(plan, seeds, t1, tick, onF) {
      const rs = [];
      for (let k = 0; k < seeds.length; k++) rs.push(await evaluateSeed(ev.snap, plan, seeds[k], t1, tick, onF && ((f) => onF((k + f) / seeds.length))));
      return combine(rs, plan);
    },
  };
  return ev;
}
export async function evaluate(snap, plan, seeds, t1, tick, onF) {
  const ev = inlineEvaluator(snap.net, snap.sc); ev.snap = snap; return ev.run(plan, seeds, t1, tick, onF);
}

// a whole day with the normal settings (scale: visitors x scale)
export async function fullRun(net, sc, plan, seed, onF, tick, stop, scale = 1) {
  const s = new Sim(net, sc, plan, { seed, history: false, scale });
  if (!(await runTo(s, sc.end, onF, tick, stop))) return null;
  return { summary: s.summary(), series: s.series };
}

// ---------------------------------------------------------------- 実際に効果が出るか（乱数を変えて丸一日を計算）
// cache: Map of `${scenario}|${visitors}|${seed}` -> run without measures (shared with the worker's baseline).
// runner(jobs [{plan, seed}], onProgress, tick, stop) -> runs (pool.js has one that uses several cores).
// Returns null if shouldStop() said so.
export function serialRunner(net, sc) {
  return async (jobs, onProgress, tick, stop) => {
    const out = [];
    for (let i = 0; i < jobs.length; i++) {
      const r = await fullRun(net, sc, jobs[i].plan, jobs[i].seed, (f) => onProgress && onProgress(Math.min(0.999, (i + f) / jobs.length)), tick, stop, jobs[i].scale || 1);
      if (!r) return null; out.push(r);
    }
    return out;
  };
}
// Each seed is a different crowd (who comes when, who goes where); scales are days with fewer / more visitors
// than expected (default: 4 seeds at the expected number, then 80 % and 120 % on the first seed).
export const SCALES = [0.8, 1.2];
export async function validatePlan({ net, sc, plan, seeds = 4, scales = SCALES, cache = new Map(), onProgress, tick, shouldStop, runner }) {
  const cases = seedList(Math.max(1, seeds | 0)).map((seed) => ({ seed, scale: 1 })).concat(scales.map((scale) => ({ seed: DEFAULT_SEED, scale })));
  const key = (c) => `${sc.id}|${sc.total.value}|${c.seed}${c.scale !== 1 ? `|x${c.scale}` : ''}`;
  const jobs = [];
  for (const c of cases) { if (!cache.has(key(c))) jobs.push({ plan: EMPTY(), ...c, base: true }); jobs.push({ plan, ...c }); }
  const out = await (runner || serialRunner(net, sc))(jobs, onProgress, tick || pause, shouldStop);
  if (!out) return null;
  jobs.forEach((j, i) => { if (j.base) cache.set(key(j), out[i]); });
  const runs = cases.map((c) => ({ seed: c.seed, scale: c.scale, visitors: Math.round(sc.total.value * c.scale), before: slim(cache.get(key(c)).summary), after: slim(out[jobs.findIndex((j) => !j.base && j.seed === c.seed && j.scale === c.scale)].summary) }));
  // percentage reduction of the most people in danger at once (drop) and of the danger person-minutes (dropMin)
  const r1 = (v) => Math.round(v * 10) / 10, mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const stats = (k) => { const d = runs.map((r) => (r.before[k] > 0 ? (1 - r.after[k] / r.before[k]) * 100 : 0)); return { mean: r1(mean(d)), min: r1(Math.min(...d)), max: r1(Math.max(...d)) }; };
  // what it costs the visitors (after minus before, mean over the runs), and where crowds went instead
  const cost = {
    waitMin: Math.round(mean(runs.map((r) => r.after.waitMin - r.before.waitMin))),
    holdMin: Math.round(mean(runs.map((r) => r.after.holdMin))),
    detourM: Math.round(mean(runs.map((r) => r.after.detourM - r.before.detourM))),
    holdBreak: Math.max(...runs.map((r) => r.after.holdBreak)),
    guided: Math.round(mean(runs.map((r) => r.after.guided))),
  };
  return {
    runs, drop: stats('dangerPeakPeople'), dropMin: stats('dangerMin'), cost, moved: movedCrowds(net, runs),
    better: runs.filter((r) => r.after.dangerPeakPeople < r.before.dangerPeakPeople).length,
  };
}
// keep the message small: the per-edge peaks are only needed for movedCrowds
function slim(s) { const { counts, ...rest } = s; return rest; }
// places that were fine without measures (< 2 人/㎡) and reach >= 3 人/㎡ with them, in how many of the runs
export function movedCrowds(net, runs) {
  const hit = new Map();
  for (const r of runs) {
    const b = new Map(r.before.peaks || []);
    for (const [e, p] of r.after.peaks || []) if (p >= 3 && (b.get(e) || 0) < 2) { const h = hit.get(e) || { edge: e, n: 0, peak: 0 }; h.n++; h.peak = Math.max(h.peak, p); hit.set(e, h); }
  }
  // one entry per place: neighbouring edges within 60 m are the same place
  const out = [];
  for (const h of [...hit.values()].sort((a, b) => b.n - a.n || b.peak - a.peak)) {
    const x = net.mx[h.edge], y = net.my[h.edge];
    if (out.some((o) => Math.hypot(o.x - x, o.y - y) < 60)) continue;
    out.push({ edge: h.edge, x, y, peak: h.peak, runs: h.n });
  }
  return out.slice(0, 6);
}

// ---------------------------------------------------------------- moves
function mulberry32(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const copyPlan = (p) => ({ guards: (p.guards || []).map((g) => ({ ...g })), arrows: (p.arrows || []).map((a) => [...a]), closed: [...(p.closed || [])], open: [...(p.open || [])] });
const planKey = (p) => JSON.stringify([p.guards.map((g) => `${Math.round(g.x / 6)},${Math.round(g.y / 6)},${g.role || 'flow'}`).sort(), [...p.open].sort((a, b) => a - b), p.arrows.map((a) => a[0] * 2 + (a[1] > 0 ? 0 : 1)).sort((a, b) => a - b), [...p.closed].sort((a, b) => a - b)]);

// keep only what fits this network and the guard budget
export function cleanPlan(net, p, maxGuards) {
  const ok = (e) => Number.isInteger(e) && e >= 0 && e < net.nE;
  const c = copyPlan(p || {});
  c.guards = c.guards.filter((g) => Number.isFinite(g.x) && Number.isFinite(g.y)).slice(0, maxGuards).map((g) => ({ ...g, role: ROLES.includes(g.role) ? g.role : 'flow' }));
  c.arrows = c.arrows.filter((a) => ok(a[0]) && (a[1] === 1 || a[1] === -1));
  c.open = c.open.filter(ok); c.closed = c.closed.filter(ok);
  return c;
}

class Mover {
  constructor(net, sc, ref, maxGuards, rnd, placeName) {   // ref: a Sim, for the scenario's widths, stalls and car-free streets
    Object.assign(this, { net, sc, ref, maxGuards, rnd, placeName });
    this.station = sc.dests.findIndex((d) => d.kind === 'station');
    this.venue = sc.dests.findIndex((d) => d.id === 'fire' || d.id === 'ichiW');
    const egress = (sc.events || []).find((ev) => /帰り|店じまい/.test(ev[1])); this.egressT = egress ? egress[0] : null;
  }
  place(x, y) { return this.placeName(x, y); }
  placeE(e) { return this.place(this.net.mx[e], this.net.my[e]); }
  pick(items, weight) {   // roulette wheel
    const w = items.map(weight), sum = w.reduce((a, b) => a + b, 0); if (!(sum > 0)) return items[Math.floor(this.rnd() * items.length)];
    let r = this.rnd() * sum; for (let i = 0; i < items.length; i++) { r -= w[i]; if (r <= 0) return items[i]; } return items[items.length - 1];
  }
  // what the best plan's latest run says: where it is still dangerous, which guard is doing little
  study(best) {
    const net = this.net, E = net.nE, hot = best.hot;
    const cover = best.plan.guards.map((g) => net.edgesWithin(g.x, g.y, GUARD_R));
    const covered = new Uint8Array(E); for (const c of cover) for (const e of c) covered[e] = 1;
    const list = []; for (let e = 0; e < E; e++) if (hot[e] >= 60) list.push(e);   // >= 1 person-minute in danger
    list.sort((a, b) => hot[b] - hot[a]);
    this.hotList = list.slice(0, 40);
    this.uncovered = this.hotList.filter((e) => !covered[e]);
    this.guardUse = cover.map((c) => c.reduce((s, e) => s + hot[e], 0));
    this.hotMax = list.length ? hot[list[0]] : 0;
  }
  // a guard that is doing the least (some randomness among the 3 least useful)
  idleGuard(plan) {
    const idx = plan.guards.map((_, i) => i).sort((a, b) => this.guardUse[a] - this.guardUse[b]).slice(0, 3);
    return idx[Math.floor(this.rnd() * idx.length)];
  }
  hotTarget(list) { const top = list.slice(0, 8); return top.length ? this.pick(top, (e) => Math.sqrt(this.best.hot[e])) : -1; }

  propose(best) {
    this.best = best; const p = best.plan, moves = [];
    const canAdd = p.guards.length < this.maxGuards && this.uncovered.length;
    if (canAdd) moves.push(['add', 3]);
    if (p.guards.length && this.uncovered.length) moves.push(['toHot', 2.5]);
    if (p.guards.length) moves.push(['nudge', 2], ['remove', 1.2]);
    if (this.hotList.length) moves.push(['open', 1.5]);
    if (p.open.length) moves.push(['unopen', 0.8]);
    if (this.station >= 0 && this.venue >= 0 && this.hotList.length) moves.push(['reroute', 1.2]);
    if (p.arrows.length) moves.push(['noArrows', 0.4]);
    if (p.guards.length) moves.push(['role', 1.5]);
    if (p.arrows.length && p.guards.length < this.maxGuards) moves.push(['guideArrow', 0.6]);
    if (!moves.length) return null;
    const [m] = this.pick(moves, (x) => x[1]);
    return this[m](copyPlan(p));
  }
  // where a guard of this role stands for hot street e: a guide at the junction end (where people can still turn),
  // the others on the street itself
  spot(e, role) {
    const net = this.net;
    if (role !== 'guide') return { x: net.mx[e], y: net.my[e] };
    const deg = (u) => net.out[u].length / 2, u = deg(net.ea[e]) >= deg(net.eb[e]) ? net.ea[e] : net.eb[e];
    return { x: net.nx[u] * 0.85 + net.mx[e] * 0.15, y: net.ny[u] * 0.85 + net.my[e] * 0.15 };
  }
  pickRole() { return this.pick([['guide', 0.55], ['flow', 0.25], ['hold', 0.2]], (r) => r[1])[0]; }
  add(p) {
    const e = this.hotTarget(this.uncovered); if (e < 0) return null;
    const role = this.pickRole();
    p.guards.push({ ...this.spot(e, role), role, why: GUARD_WHY });
    return { plan: p, move: `${this.placeE(e)}に警備員（${ROLE_NAME[role]}）を1人ふやした（${p.guards.length}人に）` };
  }
  // change what one guard does
  role(p) {
    const i = Math.floor(this.rnd() * p.guards.length), g = p.guards[i], was = g.role || 'flow';
    const role = this.pick(ROLES.filter((r) => r !== was), () => 1);
    const e = this.net.nearestEdge(g.x, g.y, 60);
    p.guards[i] = { ...g, ...(e >= 0 ? this.spot(e, role) : {}), role, why: GUARD_WHY };
    return { plan: p, move: `${this.place(g.x, g.y)}の警備員を「${ROLE_NAME[was]}」から「${ROLE_NAME[role]}」に変えた` };
  }
  // a guide where the arrows of the way home start, so that people hear about them
  guideArrow(p) {
    const net = this.net, e = p.arrows[p.arrows.length - 1][0];
    if (p.guards.some((g) => Math.hypot(g.x - net.mx[e], g.y - net.my[e]) < 30)) return null;
    p.guards.push({ x: net.mx[e], y: net.my[e], role: 'guide', why: GUARD_WHY });
    return { plan: p, move: `帰り道の矢印の入口（${this.placeE(e)}）に、案内の警備員を置いた` };
  }
  toHot(p) {
    const e = this.hotTarget(this.uncovered); if (e < 0) return null;
    const i = this.idleGuard(p), g = p.guards[i], from = this.place(g.x, g.y), to = this.placeE(e), role = g.role || 'flow';
    p.guards[i] = { ...this.spot(e, role), role, why: GUARD_WHY };
    return { plan: p, move: from === to ? `${to}の警備員を、まだ危険な場所へ動かした` : `警備員を${from}から${to}へ動かした` };
  }
  nudge(p) {
    const net = this.net, i = Math.floor(this.rnd() * p.guards.length), g = p.guards[i];
    const e0 = net.nearestEdge(g.x, g.y, 120); if (e0 < 0) return null;
    // the edges that touch this one (and, sometimes, the ones after them)
    let ring = new Set([e0]);
    const hops = this.rnd() < 0.3 ? 2 : 1;
    for (let h = 0; h < hops; h++) { const next = new Set(ring); for (const e of ring) for (const u of [net.ea[e], net.eb[e]]) { const o = net.out[u]; for (let j = 0; j < o.length; j += 2) next.add(o[j]); } ring = next; }
    const cand = [...ring].filter((e) => Math.hypot(net.mx[e] - g.x, net.my[e] - g.y) > 8);
    if (!cand.length) return null;
    const e = this.pick(cand, (f) => 1 + Math.sqrt(this.best.hot[f]));
    const from = this.place(g.x, g.y), to = this.placeE(e);
    p.guards[i] = { x: net.mx[e], y: net.my[e], role: g.role || 'flow', why: GUARD_WHY };
    return { plan: p, move: from === to ? `${to}で、警備員をとなりの通りへ動かした` : `警備員を${from}から${to}へ動かした` };
  }
  remove(p) {
    const i = this.idleGuard(p), g = p.guards[i]; p.guards.splice(i, 1);
    return { plan: p, move: `${this.place(g.x, g.y)}の警備員をへらした（${p.guards.length}人に）` };
  }
  // a street: connected edges of about the same width (within 30 %), up to ~300 m
  street(e0, ok) {
    const net = this.net, w0 = net.w[e0], seen = new Set([e0]), queue = [e0]; let len = 0;
    while (queue.length && len < 300 && seen.size < 16) {
      const e = queue.shift(); len += net.len[e];
      for (const u of [net.ea[e], net.eb[e]]) { const o = net.out[u]; for (let j = 0; j < o.length; j += 2) { const f = o[j]; if (!seen.has(f) && ok(f) && Math.abs(net.w[f] - w0) <= 0.3 * w0) { seen.add(f); queue.push(f); } } }
    }
    return [...seen];
  }
  open(p) {
    const net = this.net, s = this.ref, isOpen = new Set(p.open), closed = new Set(p.closed);
    // only where cars take most of the road: the whole road would be much wider than the sidewalks
    const ok = (e) => !s.carFree[e] && !isOpen.has(e) && !closed.has(e) && net.w[e] >= 6 && net.w[e] - s.stallW[e] >= 1.8 * s.scW[e];
    for (let tries = 0; tries < 6; tries++) {
      const h = this.hotTarget(this.hotList); if (h < 0) return null;
      const near = []; for (let e = 0; e < net.nE; e++) if (ok(e)) { const d = Math.hypot(net.mx[e] - net.mx[h], net.my[e] - net.my[h]); if (d < 120) near.push([e, d]); }
      if (!near.length) continue;
      near.sort((a, b) => a[1] - b[1]);
      const e0 = near[Math.floor(this.rnd() * Math.min(3, near.length))][0];
      const st = this.street(e0, ok); for (const e of st) p.open.push(e);
      const len = Math.round(st.reduce((a, e) => a + net.len[e], 0) / 10) * 10;
      return { plan: p, move: `${this.placeE(e0)}の通り（約${len}m）で車を止めて、道いっぱい歩けるようにした` };
    }
    return null;
  }
  unopen(p) {
    const net = this.net, isOpen = new Set(p.open), e0 = p.open[Math.floor(this.rnd() * p.open.length)];
    const st = new Set(this.street(e0, (e) => isOpen.has(e)));
    p.open = p.open.filter((e) => !st.has(e));
    const len = Math.round([...st].reduce((a, e) => a + net.len[e], 0) / 10) * 10;
    return { plan: p, move: `${this.placeE(e0)}の通り（約${len}m）は、車を止めるのをやめた` };
  }
  // the way home from the main venue to the station, avoiding the places that were still dangerous
  reroute(p) {
    const net = this.net, sc = this.sc, hot = this.best.hot;
    const from = [...sc.dests[this.venue].nodes], to = new Set(sc.dests[this.station].nodes);
    let cx = 0, cy = 0; for (const i of from) { cx += net.nx[i]; cy += net.ny[i]; } cx /= from.length; cy /= from.length;
    const s0 = from.reduce((b, i) => (Math.hypot(net.nx[i] - cx, net.ny[i] - cy) < Math.hypot(net.nx[b] - cx, net.ny[b] - cy) ? i : b), from[0]);
    const avoid = new Set(this.hotList.slice(0, 8 + Math.floor(this.rnd() * 18))), pen = 3 + this.rnd() * 9;
    const noise = new Float64Array(net.nE); for (let e = 0; e < net.nE; e++) noise[e] = 1 + 0.3 * this.rnd();
    const dist = new Float64Array(net.nN).fill(Infinity), prev = new Int32Array(net.nN).fill(-1), done = new Uint8Array(net.nN);
    dist[s0] = 0; const heap = [[0, s0]]; let goal = -1;
    const push = (k, v) => { heap.push([k, v]); let i = heap.length - 1; while (i > 0) { const q = (i - 1) >> 1; if (heap[q][0] <= k) break; [heap[i], heap[q]] = [heap[q], heap[i]]; i = q; } };
    const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { let c = 2 * i + 1; if (c >= heap.length) break; if (c + 1 < heap.length && heap[c + 1][0] < heap[c][0]) c++; if (heap[c][0] >= heap[i][0]) break; [heap[i], heap[c]] = [heap[c], heap[i]]; i = c; } } return top; };
    while (heap.length) {
      const [du, u] = pop(); if (done[u]) continue; done[u] = 1; if (to.has(u)) { goal = u; break; }
      const o = net.out[u];
      for (let i = 0; i < o.length; i += 2) {
        const e = o[i], v = o[i + 1] > 0 ? net.eb[e] : net.ea[e];
        const c = net.len[e] * (avoid.has(e) ? pen : 1) * (1 + Math.min(2, hot[e] / Math.max(1, this.hotMax) * 2)) * noise[e] / Math.sqrt(Math.max(2, net.w[e]));
        if (du + c < dist[v]) { dist[v] = du + c; prev[v] = e; push(du + c, v); }
      }
    }
    if (goal < 0) return null;
    const arrows = [];
    for (let v = goal; v !== s0 && prev[v] >= 0;) { const e = prev[v], u = net.ea[e] === v ? net.eb[e] : net.ea[e]; arrows.push([e, net.eb[e] === v ? 1 : -1, this.egressT, null]); v = u; }
    const k = (a) => a.map((x) => x[0] * 2 + (x[1] > 0 ? 0 : 1)).sort((x, y) => x - y).join();
    if (k(arrows) === k(p.arrows)) return null;
    const had = p.arrows.length > 0; p.arrows = arrows;
    const where = this.placeE(this.hotList[0]);
    return { plan: p, move: had ? `帰り道の矢印を、混んでいた${where}をさけるように引き直した` : `${where}をさける帰り道に、矢印（一方通行）を引いた` };
  }
  noArrows(p) { p.arrows = []; return { plan: p, move: '帰り道の矢印（一方通行）をやめた' }; }
}

// ---------------------------------------------------------------- the learning loop
// o: { net, sc, labels, baseRun, start, maxGuards, iters, seeds, rngSeed, evaluator, onProgress(msg), onPrep(f), shouldStop(), tick }
// onProgress gets exactly the worker's 'learn-progress' message (without type). Returns the 'learn-done' fields.
export async function learn(o) {
  const { net, sc, baseRun } = o, maxGuards = o.maxGuards ?? 10, iters = o.iters ?? 40, seeds = o.seeds || LEARN_SEEDS, tick = o.tick || pause;
  const placeName = placeNamer(o.labels), rnd = mulberry32(o.rngSeed ?? (Date.now() & 0x7fffffff));
  const stop = () => (o.shouldStop ? o.shouldStop() : false), prep = (f) => o.onPrep && o.onPrep(f);
  const win = busyWindow(sc, baseRun), ev = o.evaluator || inlineEvaluator(net, sc);
  await ev.prepare(win.t0, (f) => prep(0.4 * f), tick);
  const R = (v) => Math.round(v);
  const t0 = now();
  const base = await ev.run(EMPTY(), seeds, win.t1, tick, (f) => prep(0.4 + 0.3 * f));
  const startPlan = cleanPlan(net, o.start || planFromBaseline(net, sc, baseRun.summary, maxGuards), maxGuards);
  const same = planKey(startPlan) === planKey(EMPTY());   // nothing to start from: no need to run it twice
  const first = same ? base : await ev.run(startPlan, seeds, win.t1, tick, (f) => prep(0.7 + 0.3 * f));
  const time0 = (now() - t0) / (same ? 1 : 2);
  let best = { ...first, plan: startPlan };
  let move0 = `はじめの案: 警備員${startPlan.guards.length}人、矢印${startPlan.arrows.length}区間、車を止める道${startPlan.open.length}区間`;
  if (same) move0 = 'はじめの案: 対策なし';
  else if (base.score < best.score) { best = { ...base, plan: EMPTY() }; move0 += '。対策なしの方が良かったので、何もない所から始める'; }
  const history = [R(best.score)];
  const msg = (x) => ({ iters, base: R(base.score), history: history.slice(), plan: copyPlan(best.plan), best: R(best.score), window: win, ...x });
  o.onProgress && o.onProgress(msg({ iter: 0, score: R(first.score), accepted: true, move: move0, time: Math.round(time0) }));
  const mover = new Mover(net, sc, new Sim(net, sc, EMPTY(), { history: false }), maxGuards, rnd, placeName);
  const seen = new Set([planKey(EMPTY()), planKey(startPlan)]);
  let it = 0;
  while (it < iters && !stop()) {
    mover.study(best);
    let cand = null;
    for (let tries = 0; tries < 40 && !cand; tries++) { const c = mover.propose(best); if (c && !seen.has(planKey(c.plan))) cand = c; }
    if (!cand) break;                            // nothing new left to try
    seen.add(planKey(cand.plan));
    const t = now();
    const r = await ev.run(cand.plan, seeds, win.t1, tick);
    it++;
    const accepted = r.score < best.score;
    if (accepted) best = { ...r, plan: cand.plan };
    history.push(R(best.score));
    o.onProgress && o.onProgress(msg({ iter: it, score: R(r.score), accepted, move: cand.move, time: Math.round(now() - t) }));
    await tick();
  }
  return { plan: copyPlan(best.plan), best: R(best.score), base: R(base.score), iters: it, window: win };
}
