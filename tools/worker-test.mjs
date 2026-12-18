// The simulation worker in headless Chromium (no UI):  NODE_PATH=$(npm root -g) node tools/worker-test.mjs [iterations]
// Checks the message contracts of inspect / learn / learn-stop / validate, and that learning uses the helper worker.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const PORT = process.env.PORT || '8793', url = `http://localhost:${PORT}/`;
const srv = spawn(path.join(ROOT, 'bin/linux-amd64'), ['-port', PORT, '-noopen'], { cwd: ROOT, stdio: 'ignore' });
for (let i = 0; i < 50; i++) { try { if ((await fetch(url)).ok) break; } catch {} await new Promise((r) => setTimeout(r, 200)); }
const browser = await chromium.launch();
const page = await browser.newPage();
page.on('console', (m) => console.log('  [page]', m.text()));
page.on('pageerror', (e) => console.log('  [pageerror]', e.message));
await page.goto(url + 'data/mihara/photo.json');     // any same-origin document will do
const iters = +(process.argv[2] || 4);
try {
  const out = await page.evaluate(async (iters) => {
    const log = (...a) => console.log(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
    const city = await (await fetch('/data/mihara/city.json')).json();
    const w = new Worker('/js/sim/worker.js', { type: 'module' });
    const waiters = [];
    w.onmessage = (ev) => { const m = ev.data; for (const x of [...waiters]) if (x.test(m)) { waiters.splice(waiters.indexOf(x), 1); x.resolve(m); } if (m.type === 'learn-progress') log(`learn-progress iter ${m.iter}/${m.iters} ${m.accepted ? '採用' : '見送り'} score ${m.score} best ${m.best} base ${m.base} ${m.time} ms  ${m.move}`); };
    w.onerror = (e) => log('worker error', e.message);
    const when = (test) => new Promise((resolve) => waiters.push({ test, resolve }));
    const hms = (t) => `${Math.floor(t / 3600)}:${String(Math.floor(t / 60) % 60).padStart(2, '0')}`;
    w.postMessage({ type: 'init', city }); await when((m) => m.type === 'ready');
    w.postMessage({ type: 'load', id: 'yassa', plan: { guards: [], arrows: [], closed: [], open: [] } }); await when((m) => m.type === 'frame');
    // inspect while paused, after seeking
    w.postMessage({ type: 'seek', t: 19.5 * 3600 }); await when((m) => m.type === 'frame');
    let t0 = performance.now(); w.postMessage({ type: 'inspect', edge: 2580 }); let r = await when((m) => m.type === 'inspect');
    log(`inspect (paused, ${Math.round(performance.now() - t0)} ms) t ${hms(r.t)} ${r.data.place} dens ${r.data.dens} people ${r.data.people} series ${r.data.series.length} inflow ${r.data.inflow.length} cap ${r.data.capPerMin} in ${r.data.inflowPerMin} dest ${JSON.stringify(r.data.dest)} names ${JSON.stringify(r.data.destNames)}`);
    // inspect while playing
    w.postMessage({ type: 'play', speed: 600 }); await when((m) => m.type === 'frame');
    t0 = performance.now(); w.postMessage({ type: 'inspect', edge: 2580 }); r = await when((m) => m.type === 'inspect');
    log(`inspect (playing, ${Math.round(performance.now() - t0)} ms) t ${hms(r.t)} dens ${r.data.dens} series ${r.data.series.length}`);
    w.postMessage({ type: 'pause' });
    // learning
    t0 = performance.now(); w.postMessage({ type: 'learn', guards: 10, iters, start: null });
    const done = await when((m) => m.type === 'learn-done');
    log(`learn-done in ${Math.round((performance.now() - t0) / 1000)} s: base ${done.base} best ${done.best} iters ${done.iters} guards ${done.plan.guards.length} arrows ${done.plan.arrows.length} open ${done.plan.open.length}`);
    // inspect during learning, then stop
    w.postMessage({ type: 'learn', guards: 10, iters: 40, start: done.plan });
    await when((m) => m.type === 'learn-progress' && m.iter === 1);
    t0 = performance.now(); w.postMessage({ type: 'inspect', edge: 2580 }); r = await when((m) => m.type === 'inspect');
    log(`inspect during learning answered in ${Math.round(performance.now() - t0)} ms`);
    w.postMessage({ type: 'learn-stop' }); const st = await when((m) => m.type === 'learn-done');
    log(`learn-stop -> learn-done after ${st.iters} iterations, best ${st.best}`);
    // validation
    t0 = performance.now(); w.postMessage({ type: 'validate', plan: done.plan, seeds: 2 });
    const v = await when((m) => m.type === 'validate');
    log(`validate in ${Math.round((performance.now() - t0) / 1000)} s: drop ${JSON.stringify(v.drop)} dropMin ${JSON.stringify(v.dropMin)} better ${v.better}/${v.runs.length} ${v.runs.map((x) => `${x.seed}: ${x.before.dangerPeakPeople}->${x.after.dangerPeakPeople}`).join(', ')}`);
    return 'ok';
  }, iters);
  console.log(out);
} finally { await browser.close(); srv.kill(); }
