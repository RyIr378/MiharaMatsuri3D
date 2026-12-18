// Visual check in headless Chromium:  node tools/test/shots.mjs [outdir] [steps...]
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const OUT = process.argv[2] || path.join(ROOT, 'docs/screens'); fs.mkdirSync(OUT, { recursive: true });
const steps = process.argv.slice(3);
const srv = spawn(path.join(ROOT, 'bin/linux-amd64'), ['-port', process.env.PORT || '8791', '-noopen'], { cwd: ROOT, stdio: 'ignore' });
const url = `http://localhost:${process.env.PORT || 8791}/`;
for (let i = 0; i < 50; i++) { try { if ((await fetch(url)).ok) break; } catch {} await new Promise((r) => setTimeout(r, 200)); }
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = []; page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); }); page.on('pageerror', (e) => errors.push('pageerror ' + e.message));
const t0 = Date.now();
await page.goto(url); await page.evaluate(() => { try { localStorage.setItem('helped', '1'); } catch {} });
await page.goto(url);
await page.waitForSelector('#loading.done', { timeout: 180000 });
console.log('loaded in', Date.now() - t0, 'ms');
const shot = async (n) => { await page.waitForTimeout(600); await page.screenshot({ path: path.join(OUT, n), type: n.endsWith('.png') ? 'png' : 'jpeg', quality: n.endsWith('.png') ? undefined : 85 }); console.log('saved', n); };
for (const s of steps) {
  const k = s.indexOf('='), cmd = k < 0 ? s : s.slice(0, k), arg = k < 0 ? '' : s.slice(k + 1);
  if (cmd === 'shot') await shot(arg);
  else if (cmd === 'click') await page.click(arg);
  else if (cmd === 'wait') await page.waitForTimeout(+arg);
  else if (cmd === 'seek') await page.evaluate((t) => { const el = document.getElementById('time'); el.value = t; el.dispatchEvent(new Event('input')); el.dispatchEvent(new Event('change')); }, +arg);
  else if (cmd === 'waitprog') { await page.waitForFunction(() => !document.getElementById('progress').hidden, null, { timeout: 8000 }).catch(() => {}); await page.waitForFunction(() => document.getElementById('progress').hidden, null, { timeout: 900000 }); }
  else if (cmd === 'eval') await page.evaluate(arg);
  else if (cmd === 'scene') await page.click(`#scenes button[data-id="${arg}"]`);
}
console.log('errors:', errors.slice(0, 8).join('\n') || 'none');
await browser.close(); srv.kill();
