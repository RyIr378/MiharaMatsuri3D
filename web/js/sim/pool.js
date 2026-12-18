// Helper workers so that the optimizer's seeds and the validation runs go side by side on several CPU cores.
// The main worker always does one share itself; if helper workers cannot start (old browser, an error),
// everything simply runs in the main worker, with the same results.
import { inlineEvaluator, evaluateSeed, combine, fullRun } from './learn.js';

export class HelperPool {
  // city: the parts buildScenarios() needs; n: number of helper workers
  constructor(city, n) {
    this.workers = []; this.wait = new Map(); this.id = 0; this.broken = false;
    for (let i = 0; i < n; i++) {
      const w = new Worker(new URL('./evalworker.js', import.meta.url), { type: 'module' });
      w.onmessage = (ev) => { const m = ev.data, p = this.wait.get(m.id); if (!p) return; this.wait.delete(m.id); if (m.type === 'error') p.reject(new Error(m.message)); else p.resolve(m); };
      w.onerror = (e) => { e.preventDefault?.(); this.fail(); };
      w.postMessage({ type: 'init', city });
      this.workers.push(w);
    }
  }
  static create(city, n) {
    try { if (typeof Worker === 'undefined' || n < 1) return null; return new HelperPool({ graph: city.graph, water: city.water, pop250: city.pop250, counts: city.counts }, n); } catch { return null; }
  }
  get size() { return this.broken ? 0 : this.workers.length; }
  fail() { this.broken = true; for (const p of this.wait.values()) p.reject(new Error('helper worker stopped')); this.wait.clear(); for (const w of this.workers) w.terminate(); }
  call(i, msg) {
    return new Promise((resolve, reject) => {
      if (this.broken) { reject(new Error('no helper')); return; }
      const id = ++this.id; this.wait.set(id, { resolve, reject }); this.workers[i].postMessage({ ...msg, id });
    });
  }
}

// evaluator for learn(): seed 0 here, seed k in helper k-1 (falls back to here when a helper is missing or fails)
export function parallelEvaluator(net, sc, pool) {
  const inl = inlineEvaluator(net, sc);
  return {
    async prepare(t0, onF, tick) {
      const jobs = [inl.prepare(t0, onF, tick)];
      for (let i = 0; i < (pool?.size || 0); i++) jobs.push(pool.call(i, { type: 'prepare', sc: sc.id, total: sc.total.value, t0 }).catch(() => pool.fail()));
      await Promise.all(jobs);
    },
    async run(plan, seeds, t1, tick, onF) {
      const jobs = seeds.map((seed, k) => {
        const here = () => evaluateSeed(inl.snap, plan, seed, t1, tick, k === 0 ? onF : null);
        if (k === 0 || k - 1 >= (pool?.size || 0)) return here();
        return pool.call(k - 1, { type: 'eval', plan, seed, t1 }).then((m) => ({ danger: m.danger, hot: m.hot, wait: m.wait, walk: m.walk, pushed: m.pushed }), () => { pool.fail(); return here(); });
      });
      return combine(await Promise.all(jobs), plan);
    },
  };
}

// runner for validatePlan(): whole-day runs, one here and one in each helper at a time
export function parallelRunner(net, sc, pool) {
  return async (jobs, onProgress, tick, stop) => {
    const out = new Array(jobs.length); let next = 0, done = 0, partial = 0;
    const prog = () => onProgress && onProgress(Math.min(0.999, (done + partial) / jobs.length));
    const here = async () => {
      while (next < jobs.length) {
        const j = next++; const { plan, seed, scale = 1 } = jobs[j];
        out[j] = await fullRun(net, sc, plan, seed, (f) => { partial = f; prog(); }, tick, stop, scale); partial = 0;
        if (!out[j]) return; done++; prog();
      }
    };
    const helper = async (i) => {
      while (next < jobs.length && !(stop && stop())) {
        const j = next++; const { plan, seed, scale = 1 } = jobs[j];
        try { const m = await pool.call(i, { type: 'full', sc: sc.id, total: sc.total.value, plan, seed, scale }); out[j] = { summary: m.summary, series: m.series }; }
        catch { pool.fail(); out[j] = await fullRun(net, sc, plan, seed, null, tick, stop, scale); if (!out[j]) return; }
        done++; prog();
      }
    };
    const lanes = [here()]; for (let i = 0; i < (pool?.size || 0); i++) lanes.push(helper(i));
    await Promise.all(lanes);
    return out.every(Boolean) ? out : null;
  };
}
