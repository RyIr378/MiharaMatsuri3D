// Web Worker: owns the simulation. Messages in: init, load, play, pause, seek, compare, propose. Out: ready, frame, progress, result.
import { Sim, P, DANGER } from './core.js';
import { buildScenarios } from './scenarios.js';
import { planFromBaseline } from './propose.js';

let S, sc, sim, plan = { guards: [], arrows: [], closed: [] }, playing = false, speed = 60, timer = 0, posBuf;

function scenarioInfo(s) {
  const { net } = S;
  return {
    id: s.id, name: s.name, short: s.short, season: s.season, start: s.start, end: s.end, events: s.events, note: s.note,
    total: s.total.value, shares: s.shares, layers: s.layers,
    venues: s.dests.filter((d) => d.kind !== 'home').map((d) => { const n = [...d.nodes]; let x = 0, y = 0; for (const i of n) { x += net.nx[i]; y += net.ny[i]; } return { id: d.id, name: d.name, kind: d.kind, x: x / n.length, y: y / n.length, n: n.length }; }),
  };
}
function fresh() { sim = new Sim(S.net, sc, plan); posBuf = new Float32Array(sim.N * 3); }
function frame() {
  const n = sim.positions(posBuf);
  const pos = posBuf.slice(0, n * 3), dens = Float32Array.from(sim.dens);
  const hot = []; for (let e = 0; e < S.net.nE; e++) if (sim.dens[e] >= 2.5) hot.push(e);
  hot.sort((a, b) => sim.dens[b] - sim.dens[a]);
  postMessage({ type: 'frame', t: sim.t, n, pos, dens, people: Math.round(sim.activeCount() * P), queue: sim.queue.length * P,
    hot: hot.slice(0, 6).map((e) => ({ e, d: +sim.dens[e].toFixed(2), x: S.net.mx[e], y: S.net.my[e] })),
    m: { dangerMin: Math.round(sim.metrics.dangerPS / 60), maxDens: +sim.metrics.maxDens.toFixed(2), peak: Math.round(sim.metrics.peakPeople), arrived: Math.round(sim.metrics.arrivedHome) },
    counts: sim.countEdges.map((e) => Math.round(sim.entries[e])), done: sim.t >= sc.end }, [pos.buffer, dens.buffer]);
}
function loop() {
  if (!playing) return;
  const t0 = performance.now(); const target = Math.min(sc.end, sim.t + speed * 0.1);
  while (sim.t < target && performance.now() - t0 < 60) sim.step();
  frame();
  if (sim.t >= sc.end) { playing = false; postMessage({ type: 'result', which: 'play', summary: sim.summary(), series: sim.series }); return; }
  timer = setTimeout(loop, Math.max(0, 100 - (performance.now() - t0)));
}
function runAll(p, label) {
  const s = new Sim(S.net, sc, p); let last = 0;
  while (s.t < sc.end) { s.step(); const f = (s.t - sc.start) / (sc.end - sc.start); if (f - last > 0.04) { last = f; postMessage({ type: 'progress', label, f }); } }
  return { summary: s.summary(), series: s.series };
}
// ---------------------------------------------------------------- おまかせ提案
let baseCache = null;   // the run without measures, reused while scenario and visitor count stay the same
function baseline(label) {
  const key = `${sc.id}|${sc.total.value}`;
  if (!baseCache || baseCache.key !== key) baseCache = { key, run: runAll({ guards: [], arrows: [], closed: [] }, label) };
  return baseCache.run;
}
function propose() {
  const base = baseline('対策なしで計算中');
  const proposal = planFromBaseline(S.net, sc, base.summary);
  const after = runAll(proposal, '提案ありで計算中');
  postMessage({ type: 'proposal', plan: proposal, before: base, after });
}

onmessage = async (ev) => {
  const m = ev.data;
  if (m.type === 'init') {
    S = buildScenarios(m.city);
    postMessage({ type: 'ready', scenarios: S.list.map(scenarioInfo), P, counts: S.list[0].counts });
  } else if (m.type === 'load') {
    playing = false; clearTimeout(timer); sc = S.list.find((s) => s.id === m.id); if (m.total) sc.total.value = m.total;
    if (m.plan) plan = m.plan; fresh(); frame();
  } else if (m.type === 'plan') { plan = m.plan; if (sim) { sim.applyPlan(plan); } }
  else if (m.type === 'total') { sc.total.value = m.total; }
  else if (m.type === 'play') { speed = m.speed || speed; if (!playing) { if (sim.t >= sc.end) fresh(); playing = true; loop(); } }
  else if (m.type === 'speed') { speed = m.speed; }
  else if (m.type === 'pause') { playing = false; clearTimeout(timer); }
  else if (m.type === 'restart') { playing = false; clearTimeout(timer); fresh(); frame(); }
  else if (m.type === 'seek') {            // fast-forward from the start (the model is not reversible)
    playing = false; clearTimeout(timer); if (m.t < sim.t) fresh();
    let last = 0; while (sim.t < m.t) { sim.step(); const f = (sim.t - sc.start) / Math.max(1, m.t - sc.start); if (f - last > 0.05) { last = f; postMessage({ type: 'progress', label: 'その時刻まで進めています', f }); } }
    postMessage({ type: 'progress', f: 1 }); frame();
  } else if (m.type === 'compare') {
    const before = m.before ? runAll(m.before, '対策なしで計算中') : baseline('対策なしで計算中');
    const after = runAll(m.after || plan, '対策ありで計算中');
    postMessage({ type: 'compare', before, after });
  } else if (m.type === 'propose') propose();
  else if (m.type === 'suggest') { const base = baseline('どこが混むか計算中'); postMessage({ type: 'progress', f: 1 }); postMessage({ type: 'suggest', plan: planFromBaseline(S.net, sc, base.summary), before: base }); }
};
