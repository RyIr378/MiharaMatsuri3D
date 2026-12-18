// node tools/propose-test.mjs [yassa|shinmei] [role]  -> runs without measures, builds the proposal, runs again
// role: flow / hold / guide forces every proposed guard to that role (to compare the roles)
import fs from 'node:fs';
import { buildScenarios, fmt } from '../web/js/sim/scenarios.js';
import { Sim } from '../web/js/sim/core.js';
import { planFromBaseline } from '../web/js/sim/propose.js';
const city = JSON.parse(fs.readFileSync(new URL('../web/data/mihara/city.json', import.meta.url)));
const S = buildScenarios(city), sc = S.list.find((s) => s.id === (process.argv[2] || 'yassa'));
const run = (p) => { const t = Date.now(); const s = new Sim(S.net, sc, p); while (s.t < sc.end) s.step(); const r = s.summary(); r.ms = Date.now() - t; return r; };
const a = run({}); const plan = planFromBaseline(S.net, sc, a);
if (process.argv[3]) for (const g of plan.guards) g.role = process.argv[3];
const b = run(plan);
const f = (r) => `danger ${r.dangerMin} person-min, peak-in-danger ${r.dangerPeakPeople}, spots ${r.dangerSpots}, max ${r.maxDens}/m2 @${fmt(r.maxDensT)}, station wait max ${r.stationWaitMax}, trip ${r.avgTripMin} min, left ${r.leftAtEnd}\n    wait ${r.waitMin} person-min (held ${r.holdMin}), pushed past ${r.holdBreak}, guided ${r.guided}, detour ${r.detourM} m/person, run ${r.ms} ms`;
console.log(sc.short, 'guards', plan.guards.map((g) => g.role || 'flow').join(','), 'arrows', plan.arrows.length, 'open', plan.open.length);
console.log('before:', f(a)); console.log('after: ', f(b));
for (const [k, g] of b.guards.entries()) console.log(`  guard ${k} ${g.role}: held max ${g.heldMax}, pushed past ${g.breaks}, told ${g.informed}, missed ${g.missed}`);
const pb = new Map(a.peaks); const moved = b.peaks.filter(([e, p]) => p >= 3 && (pb.get(e) || 0) < 2).sort((x, y) => y[1] - x[1]);
console.log('new crowded places (>=3 after, <2 before):', moved.length, moved.slice(0, 6).map(([e, p]) => `${p}@(${S.net.mx[e] | 0},${S.net.my[e] | 0})`).join(' '));
