// Web Worker: owns the simulation.
// Messages in:  init, load, play, pause, seek, compare, propose, suggest, plan, total, speed, restart,
//               inspect {edge}, learn {guards, iters, start}, learn-stop, validate {plan, seeds}.
// Messages out: ready, frame, progress, result, compare, proposal, suggest,
//               inspect {edge, t, data}, learn-progress, learn-done, validate.
import { Sim, P } from './core.js';
import { buildScenarios } from './scenarios.js';
import { planFromBaseline } from './propose.js';
import { inspectEdge, placeNamer } from './inspect.js';
import { learn, validatePlan, DEFAULT_SEED, EMPTY, LEARN_SEEDS } from './learn.js';
import { HelperPool, parallelEvaluator, parallelRunner } from './pool.js';

let S, sc, sim, plan = { guards: [], arrows: [], closed: [] }, playing = false, speed = 60, timer = 0, posBuf, labels = [], placeName = () => '';
let city = null, pool;   // helper workers for learning and validation, started on first use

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
function runAll(p, label, f0 = 0, f1 = 1) {
  const s = new Sim(S.net, sc, p, { history: false }); let last = 0;
  while (s.t < sc.end) { s.step(); const f = (s.t - sc.start) / (sc.end - sc.start); if (f - last > 0.04) { last = f; postMessage({ type: 'progress', label, f: f0 + (f1 - f0) * f }); } }
  return { summary: s.summary(), series: s.series };
}
// ---------------------------------------------------------------- おまかせ提案
// runs without measures, per scenario, visitor count and random seed (the default seed is the usual run)
const runCache = new Map();
const runKey = (seed) => `${sc.id}|${sc.total.value}|${seed}`;
function baseline(label, f0, f1) {
  const k = runKey(DEFAULT_SEED);
  if (!runCache.has(k)) runCache.set(k, runAll(EMPTY(), label, f0, f1));
  return runCache.get(k);
}
function propose() {
  const base = baseline('対策なしで計算中');
  const proposal = planFromBaseline(S.net, sc, base.summary);
  const after = runAll(proposal, '提案ありで計算中');
  postMessage({ type: 'proposal', plan: proposal, before: base, after });
}

// ---------------------------------------------------------------- 学習・効果の確認（時間がかかるので、合間にほかのメッセージに答える）
// one learning session and one validation at a time; both give way to other messages between short steps.
// cancel: 'load' / 'total' (the scenario changed: the results would belong to another setting) or 'again' (a new request).
let learnJob = null, valJob = null;
function helpers() {
  if (pool === undefined) {
    const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 2;
    pool = cores >= 3 ? HelperPool.create(city, LEARN_SEEDS.length - 1) : null;   // one helper per extra seed
  }
  return pool && !pool.broken ? pool : null;
}
function cancelJobs(why) { for (const j of [learnJob, valJob]) if (j) { j.stop = true; j.cancelled = why; } learnJob = valJob = null; }
async function startLearn(m) {
  if (learnJob) { learnJob.stop = true; learnJob.cancelled = 'again'; }
  const me = learnJob = { stop: false, cancelled: null };
  const label = '学習の準備をしています';
  const base = baseline(label, 0, 0.5);
  postMessage({ type: 'progress', label, f: 0.5 });
  const res = await learn({
    net: S.net, sc, labels, baseRun: base, start: m.start || null, maxGuards: m.guards ?? 10, iters: m.iters ?? 40,
    evaluator: parallelEvaluator(S.net, sc, helpers()),
    onPrep: (f) => { if (!me.cancelled) postMessage({ type: 'progress', label, f: 0.5 + 0.5 * f }); },
    onProgress: (p) => { if (!me.cancelled) postMessage({ type: 'learn-progress', ...p }); },
    shouldStop: () => me.stop,
  });
  if (learnJob === me) learnJob = null;
  if (me.cancelled === 'again') return;               // a newer session has taken over
  // cancelled: true when the scenario or the number of visitors changed meanwhile (do not save this result)
  postMessage({ type: 'learn-done', ...res, ...(me.cancelled ? { cancelled: true } : {}) });
}
async function startValidate(m) {
  if (valJob) { valJob.stop = true; valJob.cancelled = 'again'; }
  const me = valJob = { stop: false, cancelled: null };
  const label = '効果を確かめています';
  postMessage({ type: 'progress', label, f: 0 });
  const r = await validatePlan({ net: S.net, sc, plan: m.plan || plan, seeds: m.seeds ?? 4, cache: runCache, runner: parallelRunner(S.net, sc, helpers()),
    onProgress: (f) => { if (!me.cancelled) postMessage({ type: 'progress', label, f }); }, shouldStop: () => me.stop });
  if (valJob === me) valJob = null;
  if (me.cancelled || !r) return;
  postMessage({ type: 'progress', f: 1 });
  postMessage({ type: 'validate', ...r });
}

onmessage = async (ev) => {
  const m = ev.data;
  if (m.type === 'init') {
    S = buildScenarios(m.city); city = { graph: m.city.graph, water: m.city.water, pop250: m.city.pop250, counts: m.city.counts }; labels = m.city.labels || []; placeName = placeNamer(labels);
    postMessage({ type: 'ready', scenarios: S.list.map(scenarioInfo), P, counts: S.list[0].counts });
  } else if (m.type === 'load') {
    if (!sc || sc.id !== m.id || (m.total && m.total !== sc.total.value)) cancelJobs('load');
    playing = false; clearTimeout(timer); sc = S.list.find((s) => s.id === m.id); if (m.total) sc.total.value = m.total;
    if (m.plan) plan = m.plan; fresh(); frame();
  } else if (m.type === 'plan') { plan = m.plan; if (sim) { sim.applyPlan(plan); } }
  else if (m.type === 'total') { if (sc.total.value !== m.total) cancelJobs('total'); sc.total.value = m.total; }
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
  // この場所のデータ: answered from the live simulation, playing or paused
  else if (m.type === 'inspect') postMessage({ type: 'inspect', edge: m.edge, t: sim ? sim.t : null, data: sim ? inspectEdge(sim, m.edge, placeName) : null });
  else if (m.type === 'learn') { if (sc) startLearn(m); }
  else if (m.type === 'learn-stop') { if (learnJob) learnJob.stop = true; }
  else if (m.type === 'validate') { if (sc) startValidate(m); }
};
