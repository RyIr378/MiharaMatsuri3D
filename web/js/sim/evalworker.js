// Helper worker for the learning optimizer: runs one seed of an evaluation side by side with the main worker.
// in:  init {city}, prepare {id, sc, total, t0}, eval {id, plan, seed, t1}, full {id, sc, total, plan, seed}
// out: ready, done {id, danger?, hot?, summary?, series?}, error {id, message}
import { buildScenarios } from './scenarios.js';
import { snapshotAt, evaluateSeed, fullRun } from './learn.js';

let S = null, snap = null, snapKey = '', snapSc = null, snapTotal = 0;
const tick = () => Promise.resolve();   // nothing else to answer here: run straight through

onmessage = async (ev) => {
  const m = ev.data;
  try {
    if (m.type === 'init') { S = buildScenarios(m.city); postMessage({ type: 'ready' }); }
    else if (m.type === 'prepare') {
      const sc = S.list.find((s) => s.id === m.sc); sc.total.value = m.total;
      const key = `${m.sc}|${m.total}|${m.t0}`;
      if (key !== snapKey) { snap = null; snapKey = ''; snap = await snapshotAt(S.net, sc, m.t0, null, tick); snapKey = key; snapSc = sc; snapTotal = m.total; }
      postMessage({ type: 'done', id: m.id });
    } else if (m.type === 'eval') {
      snapSc.total.value = snapTotal;          // the visitor count the snapshot was made with
      const r = await evaluateSeed(snap, m.plan, m.seed, m.t1, tick);
      postMessage({ type: 'done', id: m.id, danger: r.danger, hot: r.hot, wait: r.wait, walk: r.walk, pushed: r.pushed }, [r.hot.buffer]);
    } else if (m.type === 'full') {           // a whole day (validation)
      const sc = S.list.find((s) => s.id === m.sc); sc.total.value = m.total;
      const r = await fullRun(S.net, sc, m.plan, m.seed, null, tick, null, m.scale || 1);
      postMessage({ type: 'done', id: m.id, summary: r.summary, series: r.series });
    }
  } catch (err) { postMessage({ type: 'error', id: m.id, message: String(err && err.message || err) }); }
};
