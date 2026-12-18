// この場所のデータ（なぜ混むのか）: everything the panel shows for one street, read from the running simulation.
import { P, GUARD } from './core.js';

// "港町三丁目あたり": the nearest town-block label (国土地理院 注記, category 800)
export function placeNamer(labels) {
  const L = (labels || []).filter((l) => l[3] === 800).map(([n, x, y]) => [n, x / 10, y / 10]);
  return (x, y) => {
    let best = '', bd = Infinity;
    for (const [n, lx, ly] of L) { const d = (lx - x) ** 2 + (ly - y) ** 2; if (d < bd) { bd = d; best = n; } }
    return best ? `${best}あたり` : 'このあたり';
  };
}

// shortest distance between the polylines of two edges
function edgeGap(net, a, b) {
  const A = net.geom[a], B = net.geom[b]; let best = Infinity;
  const ps = (x, y, P0, P1) => { const dx = P1[0] - P0[0], dy = P1[1] - P0[1], L2 = dx * dx + dy * dy || 1; const t = Math.max(0, Math.min(1, ((x - P0[0]) * dx + (y - P0[1]) * dy) / L2)); return Math.hypot(P0[0] + dx * t - x, P0[1] + dy * t - y); };
  for (const [x, y] of A) for (let i = 1; i < B.length; i++) best = Math.min(best, ps(x, y, B[i - 1], B[i]));
  for (const [x, y] of B) for (let i = 1; i < A.length; i++) best = Math.min(best, ps(x, y, A[i - 1], A[i]));
  return best;
}
// edges within r metres of edge e (e itself included)
export function edgesNear(net, e, r) {
  const out = [];
  for (let f = 0; f < net.nE; f++) {
    if (f === e) { out.push(f); continue; }
    if (Math.hypot(net.mx[f] - net.mx[e], net.my[f] - net.my[e]) - net.len[e] / 2 - net.len[f] / 2 > r + 5) continue;
    if (edgeGap(net, e, f) <= r) out.push(f);
  }
  return out;
}

const r1 = (v) => Math.round(v * 10) / 10, r2 = (v) => Math.round(v * 100) / 100;

export function inspectEdge(sim, e, placeName) {
  const net = sim.net, E = net.nE;
  if (!(e >= 0 && e < E)) return null;
  const near = new Uint8Array(E); for (const f of edgesNear(net, e, 40)) near[f] = 1;
  // who is here now: walkers, standing viewers and people queueing, on this edge and within 40 m
  const dest = { station: 0, venue: 0, parking: 0, home: 0 }, origin = { train: 0, car: 0, walk: 0 }, flow = { ab: 0, ba: 0 };
  let nearAll = 0, nearGuided = 0, standing = 0;
  const byDest = new Float64Array(sim.dests.length), KIND = [null, 'train', 'car', 'walk'];
  for (let i = 0; i < sim.n; i++) {
    const st = sim.aState[i], f = sim.aEdge[i]; if (st === 9 || f < 0) continue;
    if (f === e && st === 0) { if (sim.aDir[i] > 0) flow.ab += P; else flow.ba += P; }
    if (f === e && st === 4) standing += P;           // standing to watch (dance, fireworks)
    if (!near[f]) continue;
    nearAll += P; if (sim.aGuided[i] === 1) nearGuided += P;
    const k = sim.aDest[i], kind = sim.dests[k].kind; if (kind in dest) dest[kind] += P; byDest[k] += P;
    const o = KIND[sim.aKind[i]]; if (o) origin[o] += P;
  }
  const destNames = [...byDest.keys()].filter((k) => byDest[k] > 0).sort((a, b) => byDest[b] - byDest[a]).slice(0, 3).map((k) => [sim.dests[k].name, byDest[k]]);
  // per-minute history (density x 100, people stepping onto the edge in that minute)
  const series = [], inflow = []; let inSum = 0, inN = 0;
  if (sim.histD) {
    for (let m = 0; m < sim.histN; m++) { series.push([sim.histT[m], sim.histD[m * E + e] / 100]); inflow.push([sim.histT[m], sim.histE[m * E + e]]); }
    for (let m = Math.max(0, sim.histN - 10); m < sim.histN; m++) { inSum += sim.histE[m * E + e]; inN++; }
  }
  return {
    w: r1(net.w[e]), wEff: r1(sim.wEff[e]), stallCut: r1(sim.stallW[e]), len: Math.round(net.len[e]), x: net.mx[e], y: net.my[e],
    carFree: !!sim.carFree[e], closed: !!sim.closed[e], guarded: !!sim.guarded[e], oneway: sim.oneway[e],
    // guards working on this street now, the guidance arrow here (owG) and whether a guard enforces it (staffed)
    hold: sim.holdOf[e] >= 0 ? { held: Math.round(sim.gHeldPrev[sim.holdOf[e]]), cap: GUARD.HOLD_CAP, breaks: Math.round(sim.gBreak[sim.holdOf[e]]) } : null,
    guide: sim.guideOf[e] >= 0 ? { told: Math.round(sim.gInformed[sim.guideOf[e]]), missed: Math.round(sim.gMissed[sim.guideOf[e]]) } : null,
    flowCover: r2(sim.flowCover[e]), arrow: sim.owG[e], staffed: !!sim.staffed[e],
    guidedShare: nearAll ? Math.round(nearGuided / nearAll * 100) : 0, standing,
    open: !!(sim.plan?.open || []).includes(e),
    people: Math.round(sim.people[e]), dens: r2(sim.dens[e]), peak: r2(sim.peak[e]), peakT: sim.peakT[e], overMin: Math.round(sim.overT[e] / 60),
    flow, dest, destNames, origin,
    capPerMin: Math.round(1.3 * sim.wEff[e] * 60),        // 1.3 people per metre of walkable width per second
    inflowPerMin: inN ? r1(inSum / inN) : 0,
    series, inflow,
    place: placeName ? placeName(net.mx[e], net.my[e]) : '',
  };
}
