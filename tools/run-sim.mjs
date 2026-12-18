// Run a scenario headless and print the summary:  node tools/run-sim.mjs [yassa|shinmei|holiday] [visitors]
import fs from 'node:fs';
import { buildScenarios, fmt } from '../web/js/sim/scenarios.js';
import { Sim } from '../web/js/sim/core.js';
const city = JSON.parse(fs.readFileSync(new URL('../web/data/mihara/city.json', import.meta.url)));
const id = process.argv[2] || 'yassa';
const t0 = Date.now();
const S = buildScenarios(city); const sc = S.list.find((s) => s.id === id);
if (process.argv[3]) sc.total.value = +process.argv[3];
const t1 = Date.now();
const sim = new Sim(S.net, sc, {});
while (sim.t < sc.end) sim.step();
const r = sim.summary();
console.log(`${sc.name}: build ${t1 - t0} ms, run ${Date.now() - t1} ms, agents used ${sim.n}`);
console.log(`peak people ${r.peakPeople}, max density ${r.maxDens} at ${fmt(r.maxDensT)}, danger ${r.dangerMin} person-min, station queue max ${r.stationWaitMax}, left at end ${r.leftAtEnd}, avg trip ${r.avgTripMin} min, stuck ${sim.metrics.stuck}`);
console.log('hot:', r.hot.slice(0, 6).map((h) => `${h.peak}@${fmt(h.at)} over${Math.round(h.over / 60)}m w${h.w}/${h.wEff} (${h.x | 0},${h.y | 0})`).join(' | '));
const every = sim.series.filter((s, i) => i % 30 === 0).map((s) => `${fmt(s[0])} ${s[1]}p d${s[2]} m${s[3]} q${s[4]}`); console.log(every.join(' | '));
if (id === 'holiday') {
  const real = sc.counts.map((c) => c.holiday[6]), simc = r.counts; const sr = real.reduce((a, b) => a + b, 0), ss = simc.reduce((a, b) => a + b, 0);
  const mr = sr / real.length, ms = ss / simc.length; let num = 0, d1 = 0, d2 = 0; real.forEach((v, i) => { num += (v - mr) * (simc[i] - ms); d1 += (v - mr) ** 2; d2 += (simc[i] - ms) ** 2; });
  console.log(`counts real total ${sr} sim total ${ss} ratio ${(sr / ss).toFixed(2)} corr ${(num / Math.sqrt(d1 * d2)).toFixed(2)}`);
  console.log(sc.counts.map((c, i) => `${c.id}:${real[i]}/${simc[i]}`).join(' '));
}
