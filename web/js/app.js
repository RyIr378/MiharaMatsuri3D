// App controller: loads the town, starts the simulation worker, and wires the 3D map to the panels and tools.
import { Net } from './sim/core.js';
import { MapScene, LEVELS } from './scene.js';
import { DATA_IDEAS, insights } from './data-ideas.js';

const $ = (id) => document.getElementById(id);
const fmt = (t) => `${Math.floor(t / 3600)}:${String(Math.floor(t / 60) % 60).padStart(2, '0')}`;
const num = (v) => Math.round(v).toLocaleString('ja-JP');
const store = { get(k) { try { return localStorage.getItem(k); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch {} } };
const NUMS = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯';

const city = await (await fetch('data/mihara/city.json')).json();
const net = new Net(city);
const scene = new MapScene($('map'), $('labels'), city, net);
const worker = new Worker(new URL('./sim/worker.js', import.meta.url), { type: 'module' });
window.__mc = { scene, net };   // for automated screenshots (tools/test/shots.mjs)

let scenarios = [], cur = null, playing = false, speed = 90, lastFrame = null, P = 8;
const emptyPlan = () => ({ guards: [], arrows: [], closed: [], open: [] });
let plan = emptyPlan(); const history = [];
let tool = null, layers = { counts: false, pop: false, flow: false, flowKey: '202002_0_0' }, imported = [];
let suggestions = [], proposed = null;

// ---------------------------------------------------------------- small motion helpers
// a sliding selection pill under segmented buttons ("滑る")
function placeInd(seg) { const ind = seg.querySelector('.ind'), on = seg.querySelector('button.on'); if (!ind || !on) return; ind.style.left = `${on.offsetLeft}px`; ind.style.width = `${on.offsetWidth}px`; }
// numbers glide to their new value (critically damped, ω = 10 /s)
const tweens = new Map();
function setNum(el, v, digits = 0) { const t = tweens.get(el) || { cur: v, to: v, digits }; t.to = v; t.digits = digits; tweens.set(el, t); }
function stepTweens(dt) { const k = 1 - Math.exp(-10 * dt); for (const [el, t] of tweens) { if (Math.abs(t.to - t.cur) < 0.01) t.cur = t.to; else t.cur += (t.to - t.cur) * k; el.textContent = t.digits ? t.cur.toFixed(t.digits) : num(t.cur); } }
function toast(text) { const el = $('toast'); el.textContent = text; el.hidden = false; el.style.animation = 'none'; void el.offsetWidth; el.style.animation = ''; clearTimeout(toast.t); toast.t = setTimeout(() => { el.hidden = true; }, 1800); }

// ---------------------------------------------------------------- legend
$('legend').innerHTML = LEVELS.map((l, i) => `<li><i style="background:${l.color}"></i><span>${l.name}</span><em>${i === 0 ? '1人/㎡まで' : i === LEVELS.length - 1 ? `${LEVELS[i - 1].max}人/㎡〜` : `${LEVELS[i - 1].max}〜${l.max}人/㎡`}</em></li>`).join('');
const levelOf = (d) => LEVELS.findIndex((l) => d < l.max);

// ---------------------------------------------------------------- worker
worker.onmessage = (ev) => {
  const m = ev.data;
  if (m.type === 'ready') {
    scenarios = m.scenarios; P = m.P; buildSceneButtons(); selectScenario(store.get('scenario') || 'yassa');
    $('loading').classList.add('done'); requestAnimationFrame(() => document.body.classList.add('ready'));
    setTimeout(() => { placeInd($('scenes')); placeInd(document.querySelector('.speeds')); }, 50);
    if (!store.get('helped')) $('help').hidden = false;
  } else if (m.type === 'frame') onFrame(m);
  else if (m.type === 'progress') showProgress(m.label, m.f);
  else if (m.type === 'result') { setPlaying(false); showRun(m.summary); }
  else if (m.type === 'compare') { showProgress(); showCompare(m.before, m.after, plan, false); }
  else if (m.type === 'proposal') { showProgress(); showCompare(m.before, m.after, m.plan, true); }
  else if (m.type === 'suggest') { showProgress(); openSuggestions(m.plan, m.before); }
};
worker.postMessage({ type: 'init', city });

function buildSceneButtons() {
  $('scenes').insertAdjacentHTML('beforeend', scenarios.map((s) => `<button data-id="${s.id}">${s.short}<small>${s.season}</small></button>`).join(''));
  $('scenes').onclick = (e) => { const b = e.target.closest('button'); if (b) selectScenario(b.dataset.id); };
}
function selectScenario(id) {
  cur = scenarios.find((s) => s.id === id) || scenarios[0]; store.set('scenario', cur.id);
  for (const b of $('scenes').querySelectorAll('button')) b.classList.toggle('on', b.dataset.id === cur.id); placeInd($('scenes'));
  setPlaying(false); plan = emptyPlan(); history.length = 0; refreshPlan(false); closeSuggestions();
  worker.postMessage({ type: 'load', id: cur.id, plan });
  scene.showScenario(cur);
  $('visRange').value = cur.total; $('visN').textContent = `${(cur.total / 10000).toFixed(cur.total % 10000 ? 1 : 0)}万人`; $('visNote').textContent = cur.note;
  $('events').innerHTML = cur.events.map(([t, name]) => `<span style="left:${((t - cur.start) / (cur.end - cur.start) * 100).toFixed(1)}%">${name}</span>`).join('');
  layers.counts = cur.id === 'holiday'; scene.showCounts(city.counts, null, layers.counts);
  scene.setTime(cur.start, cur.season); document.body.classList.toggle('night', scene.night > 0.6);
  Object.assign(scene.goal, cur.id === 'shinmei' ? { tx: -330, tz: -170, dist: 900 } : cur.id === 'holiday' ? { tx: -150, tz: 260, dist: 1700 } : { tx: -200, tz: 260, dist: 1450 });
}

// ---------------------------------------------------------------- frames
let hotSig = '';
function onFrame(m) {
  lastFrame = m;
  scene.setDensity(m.dens);
  scene.setPeople(m.pos, $('tgPeople').classList.contains('on') ? m.n : 0);
  $('clock').textContent = fmt(m.t);
  const ev = [...cur.events].reverse().find(([t]) => m.t >= t); $('clockNote').textContent = m.done ? '終わり' : ev ? ev[1] : '開始前';
  if (!dragTime) $('time').value = Math.round((m.t - cur.start) / (cur.end - cur.start) * 1000);
  setNum($('stPeople'), m.people); setNum($('stQueue'), m.queue); setNum($('stMax'), m.m.maxDens, 1);
  scene.setTime(m.t, cur.season); document.body.classList.toggle('night', scene.night > 0.6);
  // hot spots: tags and pulsing rings on the map, a short list with a one-click guard
  scene.clearLabels('hot'); const tagged = [];
  for (const h of m.hot) { const lv = levelOf(h.d); if (lv < 2 || tagged.length >= 4 || tagged.some((t) => Math.hypot(t.x - h.x, t.y - h.y) < 90)) continue; tagged.push(h); scene.addLabel(`${LEVELS[lv].name} ${h.d.toFixed(1)}人/㎡`, h.x, h.y, `lbl lbl-hot c${lv}`, 8 + h.d * 5, 'hot'); }
  scene.setHot(tagged.filter((h) => h.d >= 3.5));
  const list = []; for (const h of m.hot) { if (list.length >= 3 || list.some((t) => Math.hypot(t.x - h.x, t.y - h.y) < 60)) continue; list.push(h); }
  const sig = list.map((h) => `${h.e}:${h.d.toFixed(1)}`).join('|');
  if (sig !== hotSig) {
    const keep = hotSig.split('|').map((s) => s.split(':')[0]); hotSig = sig;
    $('hotList').innerHTML = list.length ? list.map((h) => { const lv = levelOf(h.d); return `<li style="${keep.includes(String(h.e)) ? 'animation:none' : ''}"><div class="hotitem"><i style="background:${LEVELS[lv].color}"></i><button class="where" data-x="${h.x}" data-y="${h.y}">${placeName(h.x, h.y)}<br><small>道幅 ${net.w[h.e].toFixed(1)}m</small></button><div><span class="d">${h.d.toFixed(1)}人/㎡</span></div></div><button class="act small" data-guard="${h.x},${h.y},${h.e}" style="margin-top:6px;width:100%">ここに警備員を置く</button></li>`; }).join('') : '<li class="muted">いまは混んでいる場所はありません</li>';
  }
  if (layers.counts && cur.id === 'holiday') scene.showCounts(city.counts, m.counts, true);
}
$('hotList').onclick = (e) => {
  const w = e.target.closest('.where'); if (w) { scene.flyTo(+w.dataset.x, +w.dataset.y, 260, 0.8); return; }
  const g = e.target.closest('[data-guard]'); if (g) { const [x, y, ed] = g.dataset.guard.split(',').map(Number); placeGuardOnEdge(ed, { x, y }); toast('警備員を置きました'); scene.flyTo(x, y, 300, 0.8); }
};
const townLabels = city.labels.filter((l) => [800, 422, 881, 673].includes(l[3]));
function placeName(x, y) { let best = '', bd = Infinity; for (const [n, lx, ly, cat] of townLabels) { const d = Math.hypot(lx / 10 - x, ly / 10 - y) + (cat === 800 ? 0 : 70); if (d < bd) { bd = d; best = n; } } return `${best.replace('三原駅', 'JR三原駅')}あたり`; }

// ---------------------------------------------------------------- time controls
function setPlaying(on) { playing = on; $('btnPlay').classList.toggle('on', on); $('btnPlay').setAttribute('aria-label', on ? '一時停止' : '再生'); }
$('btnPlay').onclick = () => { if (playing) { worker.postMessage({ type: 'pause' }); setPlaying(false); } else { worker.postMessage({ type: 'play', speed }); setPlaying(true); } };
document.querySelector('.speeds').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; speed = +b.dataset.speed; for (const x of b.parentNode.querySelectorAll('button')) x.classList.toggle('on', x === b); placeInd(b.parentNode); worker.postMessage({ type: 'speed', speed }); };
let dragTime = false;
$('time').addEventListener('input', () => { dragTime = true; $('clock').textContent = fmt(cur.start + $('time').value / 1000 * (cur.end - cur.start)); });
$('time').addEventListener('change', () => { dragTime = false; setPlaying(false); worker.postMessage({ type: 'seek', t: cur.start + $('time').value / 1000 * (cur.end - cur.start) }); });
$('visRange').addEventListener('input', () => { const v = +$('visRange').value; $('visN').textContent = `${(v / 10000).toFixed(v % 10000 ? 1 : 0)}万人`; });
$('visRange').addEventListener('change', () => { cur.total = +$('visRange').value; setPlaying(false); worker.postMessage({ type: 'total', total: cur.total }); worker.postMessage({ type: 'restart' }); });
document.querySelector('.show').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; b.classList.toggle('on'); b.setAttribute('aria-pressed', b.classList.contains('on')); if (b.id === 'tgWall') scene.setWalls(b.classList.contains('on')); if (b.id === 'tgPhoto') scene.setPhoto(b.classList.contains('on')); if (b.id === 'tgPeople' && lastFrame) scene.setPeople(lastFrame.pos, b.classList.contains('on') ? lastFrame.n : 0); };
const VIEWS = { top: { pitch: 1.5, dist: 1500 }, tilt: { pitch: 0.85, dist: 900 }, eye: { pitch: 0.16, dist: 60 } };
document.querySelector('.views').onclick = (e) => { const b = e.target.closest('button'); if (b) Object.assign(scene.goal, VIEWS[b.dataset.view]); };
$('compass').onclick = () => { scene.goal.yaw = Math.round(scene.goal.yaw / (2 * Math.PI)) * 2 * Math.PI; };
addEventListener('resize', () => { placeInd($('scenes')); placeInd(document.querySelector('.speeds')); });

// ---------------------------------------------------------------- map controls (pan with inertia, turn, tilt, zoom to cursor)
const canvas = $('map'); let drag = null;
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId); scene.vel.x = scene.vel.z = 0;
  drag = { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, btn: e.button, shift: e.shiftKey, ground: scene.pickGround(e.clientX, e.clientY), paint: tool === 'arrow' && e.button === 0 && !e.shiftKey, painted: new Set(), t: performance.now(), vx: 0, vz: 0 };
});
canvas.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y; drag.x = e.clientX; drag.y = e.clientY;
  if (drag.paint) { paintArrow(e); return; }
  if (drag.btn === 2 || drag.shift) { scene.goal.yaw -= dx * 0.006; scene.goal.pitch = Math.max(0.12, Math.min(1.52, scene.goal.pitch + dy * 0.005)); return; }
  if (!drag.ground) return;
  const p = scene.pickGround(e.clientX, e.clientY); if (!p) return;
  const mx = -(p.x - drag.ground.x), mz = p.y - drag.ground.y, now = performance.now(), dt = Math.max(1, now - drag.t) / 1000; drag.t = now;
  drag.vx = drag.vx * 0.6 + (mx / dt) * 0.4; drag.vz = drag.vz * 0.6 + (mz / dt) * 0.4;
  scene.goal.tx += mx; scene.goal.tz += mz; scene.view.tx = scene.goal.tx; scene.view.tz = scene.goal.tz; scene.applyView(); scene.dirty = true;
  drag.ground = scene.pickGround(e.clientX, e.clientY);
});
canvas.addEventListener('pointerup', (e) => {
  if (!drag) return; const moved = Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy);
  if (moved < 6) { if (drag.btn === 2 && tool) setTool(null); else if (drag.btn === 0 && tool) useTool(e); }
  else if (!drag.paint && drag.btn === 0 && !drag.shift && performance.now() - drag.t < 80) { scene.vel.x = drag.vx; scene.vel.z = drag.vz; }   // fling
  if (drag.paint && drag.painted.size) commit();
  drag = null;
});
canvas.addEventListener('wheel', (e) => {
  e.preventDefault(); const f = Math.exp(e.deltaY * (e.deltaMode ? 0.05 : 0.0016)), g = scene.goal, p = scene.pickGround(e.clientX, e.clientY);
  const nd = Math.max(25, Math.min(4500, g.dist * f)), k = 1 - nd / g.dist; g.dist = nd;
  if (p) { g.tx += (p.x - g.tx) * k; g.tz += (-p.y - g.tz) * k; }
}, { passive: false });
canvas.addEventListener('dblclick', (e) => { if (tool) return; const p = scene.pickGround(e.clientX, e.clientY); if (p) scene.flyTo(p.x, p.y, Math.max(80, scene.goal.dist * 0.45), scene.goal.pitch); });
addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT') return; const g = scene.goal, s = g.dist * 0.06, c = Math.cos(g.yaw), n = Math.sin(g.yaw), k = e.key.toLowerCase();
  if (k === 'arrowup' || k === 'w') { g.tx -= n * s; g.tz -= c * s; } else if (k === 'arrowdown' || k === 's') { g.tx += n * s; g.tz += c * s; }
  else if (k === 'arrowleft' || k === 'a') { g.tx -= c * s; g.tz += n * s; } else if (k === 'arrowright' || k === 'd') { g.tx += c * s; g.tz -= n * s; }
  else if (k === 'q') g.yaw += 0.12; else if (k === 'e') g.yaw -= 0.12; else if (k === 'r') g.pitch = Math.min(1.52, g.pitch + 0.07); else if (k === 'f') g.pitch = Math.max(0.12, g.pitch - 0.07);
  else if (k === '+' || k === '=') g.dist = Math.max(25, g.dist * 0.8); else if (k === '-') g.dist = Math.min(4500, g.dist / 0.8);
  else if (k === ' ') { e.preventDefault(); $('btnPlay').click(); } else if (k === 'escape') { setTool(null); closeSuggestions(); }
});

// ---------------------------------------------------------------- tools
const HINT = { guard: '道をクリックすると警備員が立ちます', arrow: '道をなぞると、その向きに誘導の矢印が引けます', close: '道をクリックすると通行止め', open: 'クリックした通りの車を止めて、道全体を歩けるようにします', erase: '消したい物をクリック' };
function setTool(t) {
  tool = t || null;
  for (const b of document.querySelectorAll('.tool')) b.classList.toggle('on', (b.dataset.tool || null) === tool);
  $('hint').hidden = !tool; if (tool) { $('hintText').textContent = HINT[tool]; const h = $('hint'); h.style.animation = 'none'; void h.offsetWidth; h.style.animation = ''; }
  canvas.style.cursor = tool ? 'crosshair' : '';
}
document.querySelector('.dock').addEventListener('click', (e) => { const b = e.target.closest('.tool'); if (b) setTool(b.dataset.tool === tool ? null : b.dataset.tool); });
$('hintEnd').onclick = () => setTool(null);
function snapshot() { history.push(JSON.stringify(plan)); if (history.length > 60) history.shift(); }
function commit() { refreshPlan(true); }
function refreshPlan(send) {
  scene.showPlan(plan);
  const n = plan.guards.length, a = plan.arrows.length, c = plan.closed.length, o = plan.open.length;
  $('planCount').textContent = n + a + c + o ? `警備員 ${n}人・矢印 ${a}区間・通行止め ${c}か所・開放 ${o}区間` : 'まだ何も置いていません';
  if (send) worker.postMessage({ type: 'plan', plan });
}
function streetOf(e0, maxLen = 200) {          // the street around an edge: neighbours of similar width
  const out = new Set([e0]), q = [e0]; let len = net.len[e0];
  while (q.length && len < maxLen) { const e = q.shift(); for (const u of [net.ea[e], net.eb[e]]) { const o = net.out[u]; for (let i = 0; i < o.length; i += 2) { const f = o[i]; if (out.has(f) || Math.abs(net.w[f] - net.w[e0]) > 2.5 || net.ctg[f] !== net.ctg[e0]) continue; out.add(f); q.push(f); len += net.len[f]; } } }
  return [...out];
}
function projOnEdge(e, p) { let best = 0, bd = Infinity; for (let s = 0; s <= net.len[e]; s += 1) { const [x, y] = net.pointAt(e, s); const d = Math.hypot(x - p.x, y - p.y); if (d < bd) { bd = d; best = s; } } return best; }
function placeGuardOnEdge(edge, p) { snapshot(); const [x, y] = net.pointAt(edge, projOnEdge(edge, p)); plan.guards.push({ x, y }); commit(); }
function useTool(e) {
  const p = scene.pickGround(e.clientX, e.clientY); if (!p) return;
  if (tool === 'erase') return erase(p);
  const edge = net.nearestEdge(p.x, p.y, 30); if (edge < 0) { toast('道の上をクリックしてください'); return; }
  if (tool === 'guard') return placeGuardOnEdge(edge, p);
  snapshot();
  if (tool === 'close') { if (!plan.closed.includes(edge)) plan.closed.push(edge); }
  else if (tool === 'open') { for (const f of streetOf(edge)) if (!plan.open.includes(f)) plan.open.push(f); }
  else if (tool === 'arrow') setArrow(edge, Math.hypot(net.nx[net.eb[edge]], net.ny[net.eb[edge]]) < Math.hypot(net.nx[net.ea[edge]], net.ny[net.ea[edge]]) ? 1 : -1);
  commit();
}
function setArrow(e, dir, from = null) { plan.arrows = plan.arrows.filter((a) => a[0] !== e); plan.arrows.push([e, dir, from, null]); }
function paintArrow(ev) {
  const p = scene.pickGround(ev.clientX, ev.clientY); if (!p) return; const prev = drag.lastP; drag.lastP = p; if (!prev) return;
  const e = net.nearestEdge(p.x, p.y, 20); if (e < 0) return;
  const dx = p.x - prev.x, dy = p.y - prev.y; if (Math.hypot(dx, dy) < 1) return;
  const ex = net.nx[net.eb[e]] - net.nx[net.ea[e]], ey = net.ny[net.eb[e]] - net.ny[net.ea[e]];
  if (!drag.painted.size) snapshot();
  setArrow(e, dx * ex + dy * ey >= 0 ? 1 : -1); drag.painted.add(e); scene.showPlan(plan);
}
function erase(p) {
  snapshot(); const before = JSON.stringify(plan);
  plan.guards = plan.guards.filter((g) => Math.hypot(g.x - p.x, g.y - p.y) > 25);
  const near = (e) => Math.hypot(net.mx[e] - p.x, net.my[e] - p.y) < Math.max(25, net.len[e] / 2 + 8);
  plan.arrows = plan.arrows.filter((a) => !near(a[0])); plan.closed = plan.closed.filter((e) => !near(e));
  const hit = plan.open.find(near); if (hit != null) { const st = new Set(streetOf(hit)); plan.open = plan.open.filter((e) => !st.has(e)); }
  if (JSON.stringify(plan) === before) history.pop(); else commit();
}
$('btnUndo').onclick = () => { const s = history.pop(); if (s) { plan = JSON.parse(s); commit(); } else toast('戻せるものはありません'); };
$('btnClear').onclick = () => { if (!plan.guards.length && !plan.arrows.length && !plan.closed.length && !plan.open.length) return; snapshot(); plan = emptyPlan(); commit(); toast('ぜんぶ消しました（「ひとつ戻す」で元に戻せます）'); };

// ---------------------------------------------------------------- おすすめの置き場所 (one by one, with reasons)
$('btnSuggest').onclick = () => { setPlaying(false); worker.postMessage({ type: 'pause' }); setTool(null); showProgress('どこが混むか計算中', 0); worker.postMessage({ type: 'suggest' }); };
function groupStreets(edges) {   // connected runs of edges
  const left = new Set(edges), groups = [];
  while (left.size) { const s = left.values().next().value, g = [s]; left.delete(s); for (let i = 0; i < g.length; i++) for (const u of [net.ea[g[i]], net.eb[g[i]]]) { const o = net.out[u]; for (let j = 0; j < o.length; j += 2) if (left.has(o[j])) { left.delete(o[j]); g.push(o[j]); } } groups.push(g); }
  return groups;
}
function openSuggestions(p, before) {
  const hot = before.summary.hot, near = (x, y) => hot.reduce((b, h) => (Math.hypot(h.x - x, h.y - y) < Math.hypot(b.x - x, b.y - y) ? h : b), hot[0]);
  suggestions = [];
  p.guards.forEach((g, i) => { const h = near(g.x, g.y); suggestions.push({ id: `g${i}`, kind: 'guard', x: g.x, y: g.y, title: `警備員を置く：${placeName(g.x, g.y)}`, why: `対策なしだと ${fmt(h.at)}ごろ ${h.peak}人/㎡ まで混みます（道幅 ${h.w}m、歩けるのは ${h.wEff}m）。流れ込みを止めて、立ち止まりを防ぎます。`, item: g }); });
  groupStreets(p.open || []).forEach((g, i) => { let x = 0, y = 0; for (const e of g) { x += net.mx[e]; y += net.my[e]; } x /= g.length; y /= g.length; const h = near(x, y), w = Math.max(...g.map((e) => net.w[e]));
    suggestions.push({ id: `o${i}`, kind: 'open', x, y, title: `車を止めて歩行者に開放：${placeName(x, y)}`, why: `幅 ${w.toFixed(0)}m の道ですが、車が通ると歩けるのは歩道だけです。${h ? `${fmt(h.at)}ごろ ${h.peak}人/㎡ まで混む所の近くです。` : ''}警察と相談して決める交通規制です。`, item: g }); });
  if (p.arrows?.length) { const mid = p.arrows[Math.floor(p.arrows.length / 2)][0], from = p.arrows[0][2]; let len = 0; for (const a of p.arrows) len += net.len[a[0]];
    suggestions.push({ id: 'a0', kind: 'arrow', x: net.mx[mid], y: net.my[mid], title: '帰り道を分ける（誘導の矢印）', why: `${from ? fmt(from) + 'から' : ''}駅へ向かう人を、混む道とは別の道（約${Math.round(len / 10) * 10}m）に誘導します。この道は駅への一方通行にします。`, item: p.arrows }); }
  suggestions.sort((a, b) => (a.kind === 'guard' ? 0 : a.kind === 'open' ? 1 : 2) - (b.kind === 'guard' ? 0 : b.kind === 'open' ? 1 : 2));
  if (!suggestions.length) { toast('危なくなる場所はありませんでした'); return; }
  renderSuggestions(); $('suggest').hidden = false; document.body.classList.add('sug-open'); scene.showSuggestions(suggestions, acceptSuggestion);
  $('sugNote').textContent = `対策なしで計算すると、危険な混雑の中にいる人がいちばん多いときで ${num(before.summary.dangerPeakPeople)}人。危なくなる所から順に並べています。地図の青い札を押しても置けます。`;
}
function renderSuggestions() {
  const ic = { guard: 'ic-guard', open: 'ic-open', arrow: 'ic-arrow' };
  $('sugList').innerHTML = suggestions.map((s, i) => `<li class="${s.done ? 'done' : ''}" style="animation-delay:${i * 50}ms"><i class="ic ${ic[s.kind]}"></i><b>${s.title}</b><p>${s.why}</p><div class="btns"><button class="put" data-put="${s.id}">${s.done ? '置きました' : '置く'}</button><button data-look="${s.id}">見る</button></div></li>`).join('');
}
$('sugList').onclick = (e) => { const put = e.target.closest('[data-put]'), look = e.target.closest('[data-look]'); const s = suggestions.find((x) => x.id === (put || look)?.dataset[put ? 'put' : 'look']); if (!s) return; if (put) acceptSuggestion(s); else scene.flyTo(s.x, s.y, s.kind === 'arrow' ? 600 : 300, 0.85); };
$('sugAll').onclick = () => { const n = suggestions.filter((s) => !s.done).length; for (const s of suggestions) if (!s.done) acceptSuggestion(s, true); commit(); toast(`${n}件 置きました`); };
function acceptSuggestion(s, quiet) {
  if (s.done) return; s.done = true; snapshot();
  if (s.kind === 'guard') plan.guards.push({ x: s.item.x, y: s.item.y });
  if (s.kind === 'open') for (const e of s.item) if (!plan.open.includes(e)) plan.open.push(e);
  if (s.kind === 'arrow') for (const a of s.item) setArrow(a[0], a[1], a[2]);
  scene.removeSuggestion(s.id); renderSuggestions();
  if (!quiet) { commit(); toast('置きました'); }
}
function closeSuggestions() { $('suggest').hidden = true; document.body.classList.remove('sug-open'); scene.showSuggestions([]); }

// ---------------------------------------------------------------- propose & compare
$('btnPropose').onclick = () => { setPlaying(false); worker.postMessage({ type: 'pause' }); setTool(null); showProgress('対策なしで計算中', 0); worker.postMessage({ type: 'propose' }); };
$('btnCompare').onclick = () => {
  if (!plan.guards.length && !plan.arrows.length && !plan.closed.length && !plan.open.length) { toast('先に対策を置くか、「おすすめの置き場所」を押してください'); return; }
  setPlaying(false); worker.postMessage({ type: 'pause' }); showProgress('対策なしで計算中', 0); worker.postMessage({ type: 'compare', after: plan });
};
function showProgress(label, f) {
  if (f == null || (f >= 1 && !label)) { $('progress').hidden = true; return; }
  $('progress').hidden = false; if (label) $('progLabel').textContent = label; $('progBar').style.width = `${Math.round(f * 100)}%`;
}
const METRICS = [
  ['dangerPeakPeople', '危険な混雑の中にいた人', '人', 'いちばん多いとき（4人/㎡以上）'],
  ['dangerSpots', '危険になった場所', 'か所', '5分以上 危険だった区間'],
  ['maxDens', 'いちばん混んだ所', '人/㎡', '5人/㎡を超えると身動きがとれない'],
  ['stationWaitMax', '駅で待つ人', '人', 'いちばん多いとき'],
];
function card([k, name, unit, note], a, b) {
  const va = a[k] ?? 0, vb = b[k] ?? 0, diff = vb - va, pct = va ? Math.round(-diff / va * 100) : 0;
  const cls = Math.abs(diff) < (k === 'maxDens' ? 0.05 : 1) ? 'same' : diff < 0 ? 'good' : 'bad', v = (x) => (k === 'maxDens' ? x.toFixed(1) : num(x));
  return `<div class="card"><span>${name}</span><div class="v"><s>${v(va)}</s>→<b>${v(vb)}</b><small>${unit}</small></div><div class="d ${cls}">${cls === 'same' ? 'ほぼ同じ' : cls === 'good' ? `${pct}% 減りました` : `${-pct}% 増えました`}</div><small class="muted">${note}</small></div>`;
}
function chartSVG(sa, sb) {
  const W = 800, H = 150, t0 = cur.start, t1 = cur.end, max = Math.max(10, ...sa.map((s) => s[2]), ...sb.map((s) => s[2]));
  const path = (s) => s.map((r, i) => `${i ? 'L' : 'M'}${((r[0] - t0) / (t1 - t0) * W).toFixed(1)},${(H - 18 - r[2] / max * (H - 30)).toFixed(1)}`).join('');
  const ticks = cur.events.map(([t]) => `<text x="${((t - t0) / (t1 - t0) * W).toFixed(0)}" y="${H - 2}" font-size="12" text-anchor="middle" fill="currentColor" opacity=".6">${fmt(t)}</text>`).join('');
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><path d="${path(sa)}" fill="none" stroke="#e53935" stroke-width="2.5"/><path d="${path(sb)}" fill="none" stroke="#3d7bff" stroke-width="2.5"/>${ticks}<text x="6" y="14" font-size="13" fill="currentColor">危険な混雑の中にいる人（赤：対策なし　青：対策あり）</text></svg>`;
}
let lastBefore = null;
function showCompare(before, after, p, isProposal) {
  proposed = isProposal ? p : null; lastBefore = before;
  const a = before.summary, b = after.summary, n = p.guards.length, ar = p.arrows.length, op = (p.open || []).length, cl = (p.closed || []).length;
  const drop = a.dangerPeakPeople ? Math.round((1 - b.dangerPeakPeople / a.dangerPeakPeople) * 100) : 0;
  $('modalBody').innerHTML = `<h2>${isProposal ? 'おまかせ提案の結果' : '対策の前と後'}</h2>
    <p class="verdict">${isProposal ? `警備員 <b>${n}人</b>、帰り道の誘導の矢印 <b>${ar}区間</b>、車を止めて歩行者に開放 <b>${op}区間</b> を置くと、` : `置いた対策（警備員 ${n}人・矢印 ${ar}区間・通行止め ${cl}か所・開放 ${op}区間）で、`}
    危険な混雑の中にいる人が、いちばん多いときで <b>${num(a.dangerPeakPeople)}人 → ${num(b.dangerPeakPeople)}人</b>${drop > 0 ? `（${drop}% 減）` : ''}になりました。</p>
    <div class="cmp">${METRICS.map((m) => card(m, a, b)).join('')}</div>${chartSVG(before.series, after.series)}
    <p class="muted">${cur.name}・来る人 ${num(cur.total)}人（想定）で計算。1つの点が ${P}人を表します。結果は計画を考えるための目安です。</p>`;
  $('modalActions').innerHTML = isProposal ? `<button class="plain" data-act="close">閉じる</button><button class="plain" data-act="pick">1つずつ選んで置く</button><button class="primary rim rim-strong" data-act="use">ぜんぶ地図に置く</button>` : `<button class="primary rim rim-strong" data-act="close">閉じる</button>`;
  $('modal').hidden = false;
}
function showRun(s) {
  $('modalBody').innerHTML = `<h2>${cur.short}：最後まで進みました</h2><div class="cmp">${METRICS.map(([k, name, unit, note]) => `<div class="card"><span>${name}</span><div class="v"><b>${k === 'maxDens' ? s[k].toFixed(1) : num(s[k])}</b><small>${unit}</small></div><small class="muted">${note}</small></div>`).join('')}</div>
    <p class="verdict">${s.dangerPeakPeople > 0 ? '「おすすめの置き場所」で、どこに何を置けばよいかを理由つきで見られます。' : '危険な混雑はありませんでした。'}</p>`;
  $('modalActions').innerHTML = `<button class="plain" data-act="close">閉じる</button><button class="primary rim rim-strong" data-act="suggest">おすすめの置き場所を見る</button>`; $('modal').hidden = false;
}
$('modal').onclick = (e) => {
  const act = e.target.closest('button')?.dataset.act; if (!act && e.target !== $('modal')) return;
  $('modal').hidden = true;
  if (act === 'use' && proposed) { snapshot(); plan = JSON.parse(JSON.stringify(proposed)); plan.open ||= []; commit(); worker.postMessage({ type: 'restart' }); toast('提案を置きました。▶ で確かめられます'); }
  if (act === 'pick' && proposed) openSuggestions(proposed, lastBefore);
  if (act === 'suggest') $('btnSuggest').click();
};

// ---------------------------------------------------------------- data drawer
$('btnData').onclick = () => { renderData(); $('data').hidden = false; };
$('btnHelp').onclick = () => { $('help').hidden = false; };
document.addEventListener('click', (e) => { const c = e.target.closest('[data-close]'); if (!c) return; if (c.dataset.close === 'suggest') closeSuggestions(); else $(c.dataset.close).hidden = true; if (c.dataset.close === 'help') store.set('helped', '1'); });
function renderData() {
  const st = city.meta.stats, pop = city.pop250.reduce((s, p) => s + p[5], 0), old = city.pop250.reduce((s, p) => s + p[6], 0);
  const simCol = lastFrame && cur.id === 'holiday';
  const rows = city.counts.map((c, i) => `<tr><td>${NUMS[i]} ${c.name}</td><td>${num(c.weekday[6])}</td><td>${num(c.holiday[6])}</td>${simCol ? `<td>${num(lastFrame.counts[i])}</td>` : ''}</tr>`).join('');
  $('dataBody').innerHTML = `<h2>データ</h2>
  <section><h3>この地図と計算に使っている実際のデータ</h3><div class="src">${[...city.meta.sources, { name: '国土地理院 全国最新写真（シームレス）', url: 'https://maps.gsi.go.jp/development/ichiran.html#seamlessphoto' }].map((s) => `<div><b>${s.name}</b>${dataUse(s.name, st, pop, old)}<br><a href="${s.url}" target="_blank" rel="noopener">${s.url}</a></div>`).join('')}</div></section>
  <section><h3>地図に重ねる</h3><div class="layerbtns">
    <button data-layer="counts" class="${layers.counts ? 'on' : ''}">市の通行量（16地点）</button>
    <button data-layer="pop" class="${layers.pop ? 'on' : ''}">住んでいる人（250m・高齢者の割合）</button>
    <button data-layer="flow" class="${layers.flow && layers.flowKey === '202002_0_0' ? 'on' : ''}">国の人流（1km・2020年2月 休日の昼）</button>
    <button data-layer="flow8" class="${layers.flow && layers.flowKey === '201908_0_0' ? 'on' : ''}">国の人流（2019年8月 休日の昼）</button></div></section>
  <section><h3>データから分かること</h3><div class="src">${insights(city).map((t) => `<div>${t}</div>`).join('')}</div></section>
  <section><h3>市の通行量調査（令和2年11月・8〜19時）</h3><table class="cnt"><tr><th>地点</th><th>平日</th><th>休日</th>${simCol ? '<th>計算</th>' : ''}</tr>${rows}</table>
  <p class="muted">16地点の合計は、計算でも市の調査（休日 17,871人）に近くなるように合わせています。地点ごとの差は、人がどこからどこへ行くかのデータが無いためで、そのデータがあれば地点ごとにも合わせられます。</p></section>
  <section><h3>計った人数を読み込む（CSV）</h3><p class="muted">「名前,緯度,経度,人数」の順のCSVを選ぶと、柱で表示します（カメラやセンサーの人数など）。</p><input type="file" id="csv" accept=".csv,text/csv"></section>
  <section><h3>こんなデータがあれば、こんなことができる</h3><div class="ideas">${DATA_IDEAS.map((d) => `<div class="${d.now ? 'now' : ''}"><span><b>${d.data}</b>${d.now ? '<br><small>使用中</small>' : ''}</span><i>→</i><span>${d.can}</span></div>`).join('')}</div></section>
  <section><div class="note">${cur.note}<br>建物の高さは、国土地理院の建物の種類（普通・堅ろう）と面積からの推定です。駅の南北の通路は地図データに無いため、推定で足しています。</div></section>`;
  $('dataBody').querySelector('.layerbtns').onclick = (e) => {
    const b = e.target.closest('button'); if (!b) return; const k = b.dataset.layer;
    if (k === 'counts') { layers.counts = !layers.counts; scene.showCounts(city.counts, cur.id === 'holiday' ? lastFrame?.counts : null, layers.counts); }
    if (k === 'pop') { layers.pop = !layers.pop; scene.showPop(city.pop250, layers.pop); }
    if (k === 'flow' || k === 'flow8') { const key = k === 'flow' ? '202002_0_0' : '201908_0_0'; layers.flow = !(layers.flow && layers.flowKey === key); layers.flowKey = key; scene.showFlow(city.flow1km, key, layers.flow); if (layers.flow) scene.goal.dist = Math.max(scene.goal.dist, 2600); }
    renderData();
  };
  $('csv').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return; const text = await f.text(); const [lat0, lon0] = city.meta.origin; const MX = Math.cos(lat0 * Math.PI / 180) * 111320;
    imported = text.split(/\r?\n/).map((l) => l.split(',')).filter((c) => c.length >= 4 && !isNaN(+c[1])).map((c) => ({ name: c[0], x: (+c[2] - lon0) * MX, y: (+c[1] - lat0) * 110574, count: +c[3] }));
    scene.showImported(imported, true); toast(`${imported.length}地点を読み込みました`);
  };
}
function dataUse(name, st, pop, old) {
  if (name.includes('ベクトルタイル')) return `建物 ${num(st.buildings)}棟、歩ける道 ${num(st.edges)}区間。道幅は「道路縁」の線から ${num(st.widthMeasured)}本を実測し、残り ${num(st.widthFromClass)}本は幅員の区分から。`;
  if (name.includes('標高')) return '地形（北側の山、港の低い土地）と、建物・道の高さの基準に使っています。';
  if (name.includes('国勢調査')) return `250mメッシュ ${city.pop250.length}区画に ${num(pop)}人（65歳以上 ${num(old)}人、${Math.round(old / pop * 100)}%）。歩いて来る人の出発地と、歩くのがゆっくりな人の割合に使っています。`;
  if (name.includes('人流オープンデータ')) return `1kmメッシュ ${city.flow1km.length}区画 × 2019〜2021年の各月・平日/休日・昼/深夜の滞在人口。`;
  if (name.includes('全国最新写真')) return '航空写真（約1m／駅まわりは約0.5m）を、地面と屋根に貼っています。右下の「写真」で地図の表示に切り替えられます。';
  if (name.includes('三原市')) return '16地点の歩行者・自転車の数（平成26年〜令和2年、平日と休日）。ふだんの休日の計算を合わせるのに使っています。';
  return '';
}

// ---------------------------------------------------------------- render loop
const needle = $('compass').querySelector('svg');
let lastT = performance.now();
function loop(now) {
  const dt = Math.min(0.05, (now - lastT) / 1000); lastT = now;
  stepTweens(dt);
  scene.stepFireworks(dt, cur?.id === 'yassa' && lastFrame && lastFrame.t >= 72000 && lastFrame.t < 74400);
  scene.render();
  needle.style.transform = `rotate(${scene.view.yaw}rad)`;
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);
