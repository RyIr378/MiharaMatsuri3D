// node tools/propose-test.mjs [yassa|shinmei]  -> runs without measures, builds the proposal, runs again
import fs from 'node:fs';
import { buildScenarios, fmt } from '../web/js/sim/scenarios.js';
import { Sim } from '../web/js/sim/core.js';
import { planFromBaseline } from '../web/js/sim/propose.js';
const city = JSON.parse(fs.readFileSync(new URL('../web/data/mihara/city.json', import.meta.url)));
const S = buildScenarios(city), sc = S.list.find((s) => s.id === (process.argv[2] || 'yassa'));
const run = (p) => { const s = new Sim(S.net, sc, p); while (s.t < sc.end) s.step(); return s.summary(); };
const a = run({}); const plan = planFromBaseline(S.net, sc, a); const b = run(plan);
const f = (r) => `danger ${r.dangerMin} person-min, peak-in-danger ${r.dangerPeakPeople}, spots ${r.dangerSpots}, max ${r.maxDens}/m2 @${fmt(r.maxDensT)}, station wait max ${r.stationWaitMax}, trip ${r.avgTripMin} min, left ${r.leftAtEnd}`;
console.log(sc.short, 'guards', plan.guards.length, 'arrows', plan.arrows.length, 'open', plan.open.length);
console.log('before:', f(a)); console.log('after: ', f(b));
