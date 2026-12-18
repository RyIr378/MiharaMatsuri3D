// Headless check of the worker's new parts:  node tools/learn-test.mjs [yassa|shinmei] [iterations] [validate seeds]
//  1. a full run without measures (must equal the summary from before the learning code was added)
//  2. 'inspect' for the hottest street at its worst moment
//  3. a short learning session (base -> best, time per evaluation, the moves)
//  4. validation of the おまかせ提案 plan (and of the learned plan) on several random seeds
import fs from 'node:fs';
import { buildScenarios, fmt } from '../web/js/sim/scenarios.js';
import { Sim } from '../web/js/sim/core.js';
import { planFromBaseline } from '../web/js/sim/propose.js';
import { inspectEdge, placeNamer } from '../web/js/sim/inspect.js';
import { learn, validatePlan, busyWindow, DEFAULT_SEED } from '../web/js/sim/learn.js';

const city = JSON.parse(fs.readFileSync(new URL('../web/data/mihara/city.json', import.meta.url)));
const id = process.argv[2] || 'yassa', iters = +(process.argv[3] || 15), nVal = +(process.argv[4] || 3);
const S = buildScenarios(city), sc = S.list.find((s) => s.id === id), net = S.net, placeName = placeNamer(city.labels);
const tick = () => new Promise((r) => setImmediate(r));

// 1. full run without measures -------------------------------------------------------------------
let t = Date.now();
const sim0 = new Sim(net, sc, {}); while (sim0.t < sc.end) sim0.step();
const base = { summary: sim0.summary(), series: sim0.series };
const b = base.summary;
console.log(`[1] ${sc.short} 対策なし（${Date.now() - t} ms）: danger ${b.dangerMin} person-min, peak-in-danger ${b.dangerPeakPeople}, spots ${b.dangerSpots}, max ${b.maxDens}/m2 @${fmt(b.maxDensT)}, peak people ${b.peakPeople}`);
const EXPECT = { yassa: { dangerMin: 825554, dangerPeakPeople: 12536, dangerSpots: 30, maxDens: 5.71, maxDensT: 70218, peakPeople: 42592, avgTripMin: 166.5, stationWaitMax: 984, leftAtEnd: 0 },
  shinmei: { dangerMin: 2627, dangerPeakPeople: 80, dangerSpots: 1, maxDens: 4.16, maxDensT: 38916, peakPeople: 3816, avgTripMin: 91.4, stationWaitMax: 32, leftAtEnd: 24 } }[id];
if (EXPECT && sc.total.value === { yassa: 60000, shinmei: 45000 }[id]) {
  const bad = Object.entries(EXPECT).filter(([k, v]) => b[k] !== v);
  console.log(bad.length ? `    NG: differs from the summary before the change: ${bad.map(([k, v]) => `${k} ${b[k]} (was ${v})`).join(', ')}` : '    OK: same summary as before the change');
}

// 2. inspect the hottest street at its worst moment -----------------------------------------------
const h = b.hot[0];
if (h) {
  t = Date.now();
  const live = new Sim(net, sc, {}); while (live.t < h.at) live.step();
  const d = inspectEdge(live, h.edge, placeName);
  console.log(`[2] inspect edge ${h.edge} at ${fmt(live.t)} (${Date.now() - t} ms to get there): ${d.place}`);
  console.log(`    w ${d.w} m, wEff ${d.wEff} m, stallCut ${d.stallCut}, carFree ${d.carFree}, guarded ${d.guarded}, oneway ${d.oneway}; people ${d.people}, dens ${d.dens}, peak ${d.peak} @${fmt(d.peakT)}, over ${d.overMin} min`);
  console.log(`    flow ${JSON.stringify(d.flow)}, dest ${JSON.stringify(d.dest)}, origin ${JSON.stringify(d.origin)}`);
  console.log(`    destNames ${JSON.stringify(d.destNames)}; cap ${d.capPerMin}/min, inflow ${d.inflowPerMin}/min (last 10 min); series ${d.series.length} min, last ${JSON.stringify(d.series.slice(-3))}, inflow last ${JSON.stringify(d.inflow.slice(-3))}`);
  console.log(`    history memory: ${((live.histD.byteLength + live.histE.byteLength) / 1e6).toFixed(1)} MB`);
}

// 3. learning ---------------------------------------------------------------------------------------
const win = busyWindow(sc, base);
console.log(`[3] learning ${iters} iterations, window ${fmt(win.t0)}–${fmt(win.t1)}`);
t = Date.now();
const times = [];
const res = await learn({
  net, sc, labels: city.labels, baseRun: base, start: null, maxGuards: 10, iters, rngSeed: 7, tick,
  onProgress: (m) => {
    if (m.iter > 0) times.push(m.time);
    console.log(`    ${String(m.iter).padStart(2)} ${m.accepted ? '採用' : '見送り'} score ${m.score} best ${m.best} (base ${m.base}) ${(m.time / 1000).toFixed(1)} s  ${m.move}`);
  },
});
const mean = times.length ? times.reduce((a, x) => a + x, 0) / times.length : 0;
console.log(`    base ${res.base} -> best ${res.best} (${res.base ? Math.round((1 - res.best / res.base) * 100) : 0}% lower) over ${res.iters} iterations; ${(mean / 1000).toFixed(1)} s per evaluation; total ${((Date.now() - t) / 1000).toFixed(0)} s`);
console.log(`    best plan: guards ${res.plan.guards.length} (${res.plan.guards.map((g) => g.role).join(',')}), arrows ${res.plan.arrows.length}, open ${res.plan.open.length}, closed ${res.plan.closed.length}`);

// 4. validation --------------------------------------------------------------------------------------
const cache = new Map([[`${sc.id}|${sc.total.value}|${DEFAULT_SEED}`, base]]);
const show = (name, v) => {
  console.log(`    ${name}: drop of dangerPeakPeople mean ${v.drop.mean}%, min ${v.drop.min}%, max ${v.drop.max}%, better on ${v.better}/${v.runs.length} seeds`);
  for (const r of v.runs) console.log(`      seed ${r.seed} x${r.scale} (${r.visitors}): peak-in-danger ${r.before.dangerPeakPeople} -> ${r.after.dangerPeakPeople}, danger ${r.before.dangerMin} -> ${r.after.dangerMin} person-min, wait ${r.before.waitMin} -> ${r.after.waitMin}, detour ${r.before.detourM} -> ${r.after.detourM} m, pushed past ${r.after.holdBreak}`);
  console.log(`      cost: ${JSON.stringify(v.cost)}; drop of danger person-min ${JSON.stringify(v.dropMin)}`);
  console.log(`      crowds moved to: ${v.moved.map((m) => `${placeName(m.x, m.y)} ${m.peak}人/㎡ (${m.runs}/${v.runs.length})`).join(', ') || 'none'}`);
};
t = Date.now();
const vp = await validatePlan({ net, sc, plan: planFromBaseline(net, sc, b), seeds: nVal, cache, tick });
console.log(`[4] validation on ${nVal} seeds (${((Date.now() - t) / 1000).toFixed(0)} s)`); show('おまかせ提案', vp);
t = Date.now();
const vl = await validatePlan({ net, sc, plan: res.plan, seeds: nVal, cache, tick });
console.log(`    (${((Date.now() - t) / 1000).toFixed(0)} s)`); show('学習した案', vl);
