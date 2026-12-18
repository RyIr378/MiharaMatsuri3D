// App controller: loads the town, starts the simulation worker, and wires the 3D map to the panels and tools.
import { Net, GUARD, ROLE_NAME } from './sim/core.js';
import { MapScene, LEVELS, ROLE_LOOK } from './scene.js';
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
let suggestions = [], proposed = null, inspectEdge = -1, lastInspect = 0, lastCountsAt = 0;
const hotTags = new Map();   // edge -> { L, x, y }: tags are reused, so they never blink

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
    setTimeout(() => { placeInd($('scenes')); placeInd(document.querySelector('.speeds')); placeInd($('mode')); if (store.get('mode') === '2d') setMode(true); }, 50);
    if (!store.get('helped')) $('help').hidden = false;
  } else if (m.type === 'frame') onFrame(m);
  else if (m.type === 'progress') showProgress(m.label, m.f);
  else if (m.type === 'result') { setPlaying(false); showRun(m.summary); }
  else if (m.type === 'compare') { showProgress(); showCompare(m.before, m.after, plan, false); }
  else if (m.type === 'proposal') { showProgress(); showCompare(m.before, m.after, m.plan, true); }
  else if (m.type === 'suggest') { showProgress(); openSuggestions(m.plan, m.before); }
  else if (m.type === 'inspect') { if (m.edge === inspectEdge) renderInspect(m); }
  else if (m.type === 'learn-progress') onLearnProgress(m);
  else if (m.type === 'learn-done') onLearnDone(m);
  else if (m.type === 'validate') { showProgress(); renderValidate(m); }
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
  const tagged = [];
  for (const h of m.hot) { const lv = levelOf(h.d); if (lv < 2 || tagged.length >= 4 || tagged.some((t) => Math.hypot(t.x - h.x, t.y - h.y) < 90)) continue; tagged.push({ ...h, lv }); }
  const keep = new Set();
  for (const h of tagged) {
    const text = `${LEVELS[h.lv].name} ${h.d.toFixed(1)}人/㎡`, cls = `lbl lbl-hot c${h.lv}`, lift = 8 + h.d * 5;
    let key = hotTags.has(h.e) && !keep.has(h.e) ? h.e : [...hotTags.keys()].find((k) => !keep.has(k) && Math.hypot(hotTags.get(k).x - h.x, hotTags.get(k).y - h.y) < 45);
    if (key != null) { const t = hotTags.get(key); hotTags.delete(key); scene.updateLabel(t.L, text, h.x, h.y, lift, cls); t.x = h.x; t.y = h.y; t.L.edge = h.e; hotTags.set(h.e, t); }
    else { const L = scene.addLabel(text, h.x, h.y, cls, lift, 'hot', () => openInspect(L.edge)); L.edge = h.e; hotTags.set(h.e, { L, x: h.x, y: h.y }); }
    keep.add(h.e);
  }
  for (const [k, t] of hotTags) if (!keep.has(k)) { scene.removeLabel(t.L); hotTags.delete(k); }
  scene.setHot(tagged.filter((h) => h.d >= 3.5));
  const list = []; for (const h of m.hot) { if (list.length >= 3 || list.some((t) => Math.hypot(t.x - h.x, t.y - h.y) < 60)) continue; list.push(h); }
  const sig = list.map((h) => h.e).join('|');
  if (sig !== hotSig) {
    const old = hotSig.split('|'); hotSig = sig;
    $('hotList').innerHTML = list.length ? list.map((h) => { const lv = levelOf(h.d); return `<li data-e="${h.e}" style="${old.includes(String(h.e)) ? 'animation:none' : ''}"><div class="hotitem"><i style="background:${LEVELS[lv].color}"></i><button class="where" data-e="${h.e}">${placeName(h.x, h.y)}<br><small>道幅 ${net.w[h.e].toFixed(1)}m・なぜ混む？</small></button><div><span class="d">${h.d.toFixed(1)}人/㎡</span></div></div><button class="act small" data-guard="${h.x},${h.y},${h.e}">手前の分かれ道で案内する</button></li>`; }).join('') : '<li class="muted">いまは混んでいる場所はありません</li>';
  } else for (const h of list) { const li = $('hotList').querySelector(`li[data-e="${h.e}"]`); if (!li) continue; const lv = levelOf(h.d); li.querySelector('.d').textContent = `${h.d.toFixed(1)}人/㎡`; li.querySelector('i').style.background = LEVELS[lv].color; }
  if (layers.counts && cur.id === 'holiday' && performance.now() - lastCountsAt > 2500) { lastCountsAt = performance.now(); scene.showCounts(city.counts, m.counts, true); }
  if (inspectEdge >= 0 && performance.now() - lastInspect > 1500) { lastInspect = performance.now(); worker.postMessage({ type: 'inspect', edge: inspectEdge }); }
}
$('hotList').onclick = (e) => {
  const w = e.target.closest('.where'); if (w) { openInspect(+w.dataset.e); return; }
  const g = e.target.closest('[data-guard]'); if (g) { const [x, y, ed] = g.dataset.guard.split(',').map(Number); placeGuide(ed); toast('案内の警備員を、手前の分かれ道に置きました'); scene.flyTo(x, y, 300, 0.8); }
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
function setMode(m2d) {
  for (const b of $('mode').querySelectorAll('button')) b.classList.toggle('on', (b.dataset.mode === '2d') === m2d); placeInd($('mode'));
  scene.set2D(m2d); store.set('mode', m2d ? '2d' : '3d'); document.querySelector('.views').style.visibility = m2d ? 'hidden' : '';
  if (m2d) { scene.goal.yaw = Math.round(scene.goal.yaw / (2 * Math.PI)) * 2 * Math.PI; }
}
$('mode').onclick = (e) => { const b = e.target.closest('button'); if (b) setMode(b.dataset.mode === '2d'); };
// view pad: a click turns 45° (or tilts one step) with the camera spring; holding keeps turning; くるくる keeps the map turning slowly
let spin = false, hold = null;
const VP = { left: [0.785, 0], right: [-0.785, 0], up: [0, 0.18], down: [0, -0.18] };
function stepView(k, f = 1) { const [dy, dp] = VP[k]; scene.goal.yaw += dy * f; if (!scene.is2D) scene.goal.pitch = Math.max(0.12, Math.min(1.52, scene.goal.pitch + dp * f)); }
$('viewpad').addEventListener('pointerdown', (e) => {
  const b = e.target.closest('[data-vp]'); if (!b) return; const k = b.dataset.vp;
  if (k === 'spin') { spin = !spin; b.classList.toggle('on', spin); b.setAttribute('aria-pressed', spin); return; }
  hold = { k, t0: performance.now(), turned: false }; b.setPointerCapture(e.pointerId);
});
addEventListener('pointerup', () => { if (hold && !hold.turned) stepView(hold.k); hold = null; });
addEventListener('pointercancel', () => { hold = null; });
function stepHold(dt) {
  if (spin && !drag) scene.goal.yaw += 0.18 * dt;                          // about one turn in 35 s
  if (hold && performance.now() - hold.t0 > 280) { hold.turned = true; stepView(hold.k, dt * (hold.k === 'left' || hold.k === 'right' ? 1.6 : 2.2)); }
}
addEventListener('resize', () => { placeInd($('scenes')); placeInd(document.querySelector('.speeds')); placeInd($('mode')); });

// ---------------------------------------------------------------- map controls (pan with inertia, turn, tilt, zoom to cursor)
const canvas = $('map'); let drag = null;
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId); scene.vel.x = scene.vel.z = 0;
  if (spin && e.button === 2) { spin = false; document.querySelector('.vp-spin').classList.remove('on'); }
  drag = { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, btn: e.button, shift: e.shiftKey, ground: scene.pickGround(e.clientX, e.clientY), paint: tool === 'arrow' && e.button === 0 && !e.shiftKey, painted: new Set(), t: performance.now(), vx: 0, vz: 0 };
});
canvas.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y; drag.x = e.clientX; drag.y = e.clientY;
  if (drag.paint) { paintArrow(e); return; }
  if (drag.btn === 2 || drag.shift) { scene.goal.yaw -= dx * 0.006; if (!scene.is2D) scene.goal.pitch = Math.max(0.12, Math.min(1.52, scene.goal.pitch + dy * 0.005)); return; }
  if (!drag.ground) return;
  const p = scene.pickGround(e.clientX, e.clientY); if (!p) return;
  const mx = -(p.x - drag.ground.x), mz = p.y - drag.ground.y, now = performance.now(), dt = Math.max(1, now - drag.t) / 1000; drag.t = now;
  drag.vx = drag.vx * 0.6 + (mx / dt) * 0.4; drag.vz = drag.vz * 0.6 + (mz / dt) * 0.4;
  scene.goal.tx += mx; scene.goal.tz += mz; scene.view.tx = scene.goal.tx; scene.view.tz = scene.goal.tz; scene.applyView(); scene.dirty = true;
  drag.ground = scene.pickGround(e.clientX, e.clientY);
});
canvas.addEventListener('pointerup', (e) => {
  if (!drag) return; const moved = Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy);
  if (moved < 6) { if (drag.btn === 2 && tool) setTool(null); else if (drag.btn === 0 && tool) useTool(e); else if (drag.btn === 0) { const p = scene.pickGround(e.clientX, e.clientY), ed = p ? net.nearestEdge(p.x, p.y, 15) : -1; if (ed >= 0) openInspect(ed); } }
  else if (!drag.paint && drag.btn === 0 && !drag.shift && performance.now() - drag.t < 80) { scene.vel.x = drag.vx; scene.vel.z = drag.vz; }   // fling
  if (drag.paint && drag.painted.size) commit();
  drag = null;
});
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (!e.ctrlKey && Math.abs(e.deltaX) > Math.abs(e.deltaY) * 1.2) { scene.goal.yaw -= e.deltaX * 0.004; return; }   // two-finger sideways = turn
  const f = Math.exp(e.deltaY * (e.deltaMode ? 0.05 : 0.0016)), g = scene.goal, p = scene.pickGround(e.clientX, e.clientY);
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
  else if (k === ' ') { e.preventDefault(); $('btnPlay').click(); } else if (k === 'escape') { setTool(null); for (const s of SIDES) if (!$(s).hidden) closeSide(s); }
});

// ---------------------------------------------------------------- tools
const HINT = { arrow: '道をなぞると、その向きに誘導の矢印が引けます。矢印は看板です。気づいて従うのは約6割で、警備員が近くに立つ所だけ全員がその向きに歩きます', close: '道をクリックすると通行止め', open: 'クリックした通りの車を止めて、道全体を歩けるようにします', erase: '消したい物をクリック' };
// what a guard of each role does, with the assumed limits of one person (想定)
const ROLE_HINT = {
  flow: `道をクリック：向かい合う流れを左右に分けて、立ち止まりを防ぎます（1人で道幅 ${GUARD.FLOW_W}m まで）`,
  hold: `道をクリック：混みすぎたら手前で止めます（1人で ${GUARD.HOLD_CAP}人・${GUARD.HOLD_PATIENCE / 60}分まで。それを超えると押し切られます）`,
  guide: `分かれ道をクリック：通る人に空いた道を案内します（1人で1分に ${GUARD.GUIDE_PER_MIN}人まで、従うのは ${Math.round(GUARD.GUIDE_COMPLY * 100)}%）`,
};
let guardRole = ROLE_NAME[store.get('guardRole')] ? store.get('guardRole') : 'guide';
function setTool(t) {
  tool = t || null;
  for (const b of document.querySelectorAll('.tool')) b.classList.toggle('on', (b.dataset.tool || null) === tool);
  $('hint').hidden = !tool; $('roles').hidden = tool !== 'guard';
  if (tool) { showHint(); const h = $('hint'); h.style.animation = 'none'; void h.offsetWidth; h.style.animation = ''; }
  canvas.style.cursor = tool ? 'crosshair' : '';
}
function showHint() {
  $('hintText').textContent = tool === 'guard' ? ROLE_HINT[guardRole] : HINT[tool];
  for (const b of $('roles').children) b.classList.toggle('on', b.dataset.role === guardRole);
}
$('roles').onclick = (e) => { const b = e.target.closest('[data-role]'); if (!b) return; guardRole = b.dataset.role; store.set('guardRole', guardRole); showHint(); };
document.querySelector('.dock').addEventListener('click', (e) => { const b = e.target.closest('.tool'); if (b) setTool(b.dataset.tool === tool ? null : b.dataset.tool); });
$('hintEnd').onclick = () => setTool(null);
function snapshot() { history.push(JSON.stringify(plan)); if (history.length > 60) history.shift(); }
function commit() { refreshPlan(true); }
function refreshPlan(send) {
  scene.showPlan(plan);
  const n = plan.guards.length, a = plan.arrows.length, c = plan.closed.length, o = plan.open.length;
  const byRole = ['guide', 'flow', 'hold'].map((r) => [r, plan.guards.filter((g) => (g.role || 'flow') === r).length]).filter(([, k]) => k).map(([r, k]) => `${ROLE_LOOK[r].tag}${k}`).join('・');
  $('planCount').textContent = n + a + c + o ? `警備員 ${n}人${n ? `（${byRole}）` : ''}・矢印 ${a}区間・通行止め ${c}か所・開放 ${o}区間` : 'まだ何も置いていません';
  if (send) worker.postMessage({ type: 'plan', plan });
}
function streetOf(e0, maxLen = 200) {          // the street around an edge: neighbours of similar width
  const out = new Set([e0]), q = [e0]; let len = net.len[e0];
  while (q.length && len < maxLen) { const e = q.shift(); for (const u of [net.ea[e], net.eb[e]]) { const o = net.out[u]; for (let i = 0; i < o.length; i += 2) { const f = o[i]; if (out.has(f) || Math.abs(net.w[f] - net.w[e0]) > 2.5 || net.ctg[f] !== net.ctg[e0]) continue; out.add(f); q.push(f); len += net.len[f]; } } }
  return [...out];
}
function projOnEdge(e, p) { let best = 0, bd = Infinity; for (let s = 0; s <= net.len[e]; s += 1) { const [x, y] = net.pointAt(e, s); const d = Math.hypot(x - p.x, y - p.y); if (d < bd) { bd = d; best = s; } } return best; }
function placeGuardOnEdge(edge, p, role = guardRole) { snapshot(); const [x, y] = net.pointAt(edge, projOnEdge(edge, p)); plan.guards.push({ x, y, role }); commit(); }
// a guide for a crowded street stands at its junction end, where people can still choose another way
function junctionOf(e) { const deg = (u) => net.out[u].length / 2; return deg(net.ea[e]) >= deg(net.eb[e]) ? net.ea[e] : net.eb[e]; }
function placeGuide(e) { snapshot(); const u = junctionOf(e); plan.guards.push({ x: net.nx[u] * 0.85 + net.mx[e] * 0.15, y: net.ny[u] * 0.85 + net.my[e] * 0.15, role: 'guide' }); commit(); }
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
  p.guards.forEach((g, i) => {
    const h = near(g.x, g.y), role = g.role || 'flow', crowd = h && Math.hypot(h.x - g.x, h.y - g.y) < 80 ? `対策なしだと ${fmt(h.at)}ごろ ${h.peak}人/㎡ まで混む通り（道幅 ${h.w}m、歩けるのは ${h.wEff}m）の手前です。` : '';
    const what = g.why && g.why.startsWith('帰り道') ? `帰り道の矢印の入口です。駅へ向かう人に、矢印の道を案内します（1分に約${GUARD.GUIDE_PER_MIN}人まで）。看板だけより、従う人が増えます。`
      : role === 'guide' ? `${crowd}通る人に、すいている道を案内します（1分に約${GUARD.GUIDE_PER_MIN}人まで、従うのは約${Math.round(GUARD.GUIDE_COMPLY * 100)}%）。`
      : role === 'hold' ? `${crowd}混みすぎたら手前で止めます（1人で約${GUARD.HOLD_CAP}人まで）。` : `${crowd}向かい合う流れを左右に分けて、立ち止まりを防ぎます。`;
    suggestions.push({ id: `g${i}`, kind: 'guard', x: g.x, y: g.y, title: `警備員（${ROLE_LOOK[role].tag}）：${placeName(g.x, g.y)}`, why: what, item: g });
  });
  groupStreets(p.open || []).forEach((g, i) => { let x = 0, y = 0; for (const e of g) { x += net.mx[e]; y += net.my[e]; } x /= g.length; y /= g.length; const h = near(x, y), w = Math.max(...g.map((e) => net.w[e]));
    suggestions.push({ id: `o${i}`, kind: 'open', x, y, title: `車を止めて歩行者に開放：${placeName(x, y)}`, why: `幅 ${w.toFixed(0)}m の道ですが、車が通ると歩けるのは歩道だけです。${h ? `${fmt(h.at)}ごろ ${h.peak}人/㎡ まで混む所の近くです。` : ''}警察と相談して決める交通規制です。`, item: g }); });
  if (p.arrows?.length) { const mid = p.arrows[Math.floor(p.arrows.length / 2)][0], from = p.arrows[0][2]; let len = 0; for (const a of p.arrows) len += net.len[a[0]];
    suggestions.push({ id: 'a0', kind: 'arrow', x: net.mx[mid], y: net.my[mid], title: '帰り道を分ける（誘導の矢印）', why: `${from ? fmt(from) + 'から' : ''}駅へ向かう人を、混む道とは別の道（約${Math.round(len / 10) * 10}m）に誘導する看板です。気づいて従うのは約${Math.round(GUARD.SIGN_COMPLY * 100)}%（想定）。入口の案内の警備員と組み合わせると、従う人が増えます。`, item: p.arrows }); }
  suggestions.sort((a, b) => (a.kind === 'guard' ? 0 : a.kind === 'open' ? 1 : 2) - (b.kind === 'guard' ? 0 : b.kind === 'open' ? 1 : 2));
  if (!suggestions.length) { toast('危なくなる場所はありませんでした'); return; }
  openSide('suggest'); renderSuggestions(); scene.showSuggestions(suggestions, acceptSuggestion);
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
  if (s.kind === 'guard') plan.guards.push({ x: s.item.x, y: s.item.y, role: s.item.role || 'flow' });
  if (s.kind === 'open') for (const e of s.item) if (!plan.open.includes(e)) plan.open.push(e);
  if (s.kind === 'arrow') for (const a of s.item) setArrow(a[0], a[1], a[2]);
  scene.removeSuggestion(s.id); renderSuggestions();
  if (!quiet) { commit(); toast('置きました'); }
}
const SIDES = ['suggest', 'inspect', 'learn'];
function openSide(id) { for (const k of SIDES) if (k !== id && !$(k).hidden) closeSide(k); $(id).hidden = false; document.body.classList.add('side-open'); }
function closeSide(id) {
  $(id).hidden = true;
  if (id === 'suggest') scene.showSuggestions([]);
  if (id === 'inspect') { inspectEdge = -1; scene.setFocus(null); }
  if (id === 'learn' && learnPreview) { learnPreview = false; scene.showPlan(plan); }
  if (SIDES.every((k) => $(k).hidden)) document.body.classList.remove('side-open');
}
function closeSuggestions() { closeSide('suggest'); }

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
// what the measures cost the visitors: change from before to after (lower is better for all four)
const COSTS = [
  ['waitMin', '待たされた時間', '人・分', (a, b) => `混んだ道の手前で待った合計${b.holdMin ? `（うち警備員が止めた ${num(b.holdMin)}人・分）` : ''}`],
  ['detourM', '遠回り', 'm', () => '最短の道より多く歩いた距離（1人あたり）'],
  ['holdBreak', '警備員を押し切った人', '人', () => `止めておける人数（1人 ${GUARD.HOLD_CAP}人）や時間（${GUARD.HOLD_PATIENCE / 60}分）を超えて入った人`],
  ['guided', '案内に従った人', '人', () => `声かけ（従うのは${Math.round(GUARD.GUIDE_COMPLY * 100)}%）や矢印の看板（${Math.round(GUARD.SIGN_COMPLY * 100)}%）で道を変えた人`, true],
];
const big = (v) => (Math.abs(v) >= 100000 ? `${(v / 10000).toFixed(1)}万` : num(v));   // 489,962 -> 49.0万
function costCard([k, name, unit, note, info], a, b) {
  const va = a[k] ?? 0, vb = b[k] ?? 0, diff = vb - va;
  const cls = info ? 'same' : Math.abs(diff) < Math.max(1, Math.abs(va) * 0.02) ? 'same' : diff < 0 ? 'good' : 'bad';
  const d = info ? '' : cls === 'same' ? 'ほぼ同じ' : `${diff > 0 ? '+' : '−'}${big(Math.abs(diff))}${unit === '人・分' ? '' : unit}${va ? `（${diff > 0 ? '+' : '−'}${Math.round(Math.abs(diff) / va * 100)}%）` : ''}`;
  return `<div class="card"><span>${name}</span><div class="v">${info ? '' : `<s>${big(va)}</s>→`}<b>${big(vb)}</b><small>${unit}</small></div>${d ? `<div class="d ${cls}">${d}</div>` : ''}<small class="muted">${note(a, b)}</small></div>`;
}
// places that were fine without the measures (< 2 人/㎡) and get crowded (>= 3) with them: the crowd moved there
function movedPlaces(a, b) {
  const pb = new Map(a.peaks || []), out = [];
  for (const [e, pk] of (b.peaks || []).filter(([e, pk]) => pk >= 3 && (pb.get(e) || 0) < 2).sort((x, y) => y[1] - x[1])) {
    if (out.some((o) => Math.hypot(net.mx[o.e] - net.mx[e], net.my[o.e] - net.my[e]) < 60 || o.name === placeName(net.mx[e], net.my[e]))) continue;
    out.push({ e, pk, was: pb.get(e) || 0, name: placeName(net.mx[e], net.my[e]) }); if (out.length >= 5) break;
  }
  return out;
}
function movedHTML(list) {
  if (!list.length) return '<p class="muted">対策で混雑がほかの場所へ移って、新しく混む（3人/㎡以上）所はありませんでした。</p>';
  return `<ul class="moved">${list.map((m) => `<li><i class="rdot" style="background:${LEVELS[levelOf(m.pk)].color}"></i><span>${m.name}　${m.was ? `${m.was.toFixed(1)} → ` : ''}<b>${m.pk.toFixed(1)}人/㎡</b></span><button class="plain" data-goto="${m.e}">見る</button></li>`).join('')}</ul>`;
}
// each guard's load against what one person can do (想定)
function guardLoad(p, b) {
  if (!b.guards?.length) return '';
  const rows = b.guards.map((g, i) => {
    const gd = p.guards[i]; if (!gd) return '';
    let load = '', ok = true;
    if (g.role === 'hold') { ok = !g.breaks; load = `いちばん多いとき <b>${num(g.heldMax)}人</b> を止めた（目安 ${GUARD.HOLD_CAP}人まで）${g.breaks ? `／<span class="over">${num(g.breaks)}人に押し切られた</span>` : ''}`; }
    else if (g.role === 'guide') { const all = g.informed + g.missed, miss = all ? Math.round(g.missed / all * 100) : 0; ok = miss < 20; load = `<b>${num(g.informed)}人</b> に声をかけた${g.missed ? `／<span class="${ok ? '' : 'over'}">${num(g.missed)}人（${miss}%）には手が回らなかった${ok ? '' : `。${Math.ceil(all / Math.max(1, g.informed))}人いると足りる`}</span>` : ''}`; }
    else { const e = net.nearestEdge(gd.x, gd.y, 40), w = e >= 0 ? net.w[e] : 0; ok = w <= GUARD.FLOW_W * 1.05; load = `道幅 ${w.toFixed(1)}m${ok ? '（1人で受け持てる幅）' : `<span class="over">（1人で受け持てるのは ${GUARD.FLOW_W}m まで。${Math.ceil(w / GUARD.FLOW_W)}人いると足りる）</span>`}`; }
    return `<tr><td><i class="rdot r-${g.role}"></i> ${ROLE_LOOK[g.role].tag}</td><td>${placeName(gd.x, gd.y)}</td><td>${load}</td><td class="${ok ? 'okk' : 'over'}">${ok ? '足りる' : '足りない'}</td></tr>`;
  }).join('');
  return `<h3 class="sub">警備員ごとの負担（1人でできる量の目安と比べて）</h3><table class="gload"><tr><th>役割</th><th>場所</th><th>この日の計算</th><th></th></tr>${rows}</table>`;
}
const ASSUME = `<p class="assume"><b>想定</b>　警備員1人が受け持てるのは半径${GUARD.R}m。流れの整理は道幅${GUARD.FLOW_W}mまで。せき止めは${GUARD.HOLD_CAP}人・${GUARD.HOLD_PATIENCE / 60}分まで（超えると押し切られる）。迂回の案内は1分に${GUARD.GUIDE_PER_MIN}人まで声をかけられ、従うのは${Math.round(GUARD.GUIDE_COMPLY * 100)}%。矢印の看板に気づいて従うのは${Math.round(GUARD.SIGN_COMPLY * 100)}%で、一方通行を全員に守らせるには近く（${GUARD.STAFF_R}m）に警備員が必要。案内を聞いていない人は、ふだん通りの道を選びます。どれも現場の目安で、実際の配置で確かめて直す数字です。</p>`;
let lastBefore = null;
function showCompare(before, after, p, isProposal) {
  proposed = isProposal ? p : null; lastBefore = before;
  const a = before.summary, b = after.summary, n = p.guards.length, ar = p.arrows.length, op = (p.open || []).length, cl = (p.closed || []).length;
  const drop = a.dangerPeakPeople ? Math.round((1 - b.dangerPeakPeople / a.dangerPeakPeople) * 100) : 0;
  $('modalBody').innerHTML = `<h2>${isProposal ? 'おまかせ提案の結果' : '対策の前と後'}</h2>
    <p class="verdict">${isProposal ? `警備員 <b>${n}人</b>、帰り道の誘導の矢印 <b>${ar}区間</b>、車を止めて歩行者に開放 <b>${op}区間</b> を置くと、` : `置いた対策（警備員 ${n}人・矢印 ${ar}区間・通行止め ${cl}か所・開放 ${op}区間）で、`}
    危険な混雑の中にいる人が、いちばん多いときで <b>${num(a.dangerPeakPeople)}人 → ${num(b.dangerPeakPeople)}人</b>${drop > 0 ? `（${drop}% 減）` : ''}になりました。</p>
    <div class="cmp">${METRICS.map((m) => card(m, a, b)).join('')}</div>${chartSVG(before.series, after.series)}
    <h3 class="sub">そのかわりに増えるもの</h3><div class="cmp cost">${COSTS.map((c) => costCard(c, a, b)).join('')}</div>
    <h3 class="sub">混雑が移った場所</h3>${movedHTML(movedPlaces(a, b))}
    ${guardLoad(p, b)}${ASSUME}
    <p class="muted">${cur.name}・来る人 ${num(cur.total)}人（想定）で計算。1つの点が ${P}人を表します。結果は計画を考えるための目安です。乱数や人数を変えた確かめは「学習して最適化」の「効果を確かめる」でできます。</p>`;
  $('modalActions').innerHTML = isProposal ? `<button class="plain" data-act="close">閉じる</button><button class="plain" data-act="pick">1つずつ選んで置く</button><button class="primary rim rim-strong" data-act="use">ぜんぶ地図に置く</button>` : `<button class="primary rim rim-strong" data-act="close">閉じる</button>`;
  $('modal').hidden = false;
}
function showRun(s) {
  $('modalBody').innerHTML = `<h2>${cur.short}：最後まで進みました</h2><div class="cmp">${METRICS.map(([k, name, unit, note]) => `<div class="card"><span>${name}</span><div class="v"><b>${k === 'maxDens' ? s[k].toFixed(1) : num(s[k])}</b><small>${unit}</small></div><small class="muted">${note}</small></div>`).join('')}</div>
    <p class="verdict">${s.dangerPeakPeople > 0 ? '「おすすめの置き場所」で、どこに何を置けばよいかを理由つきで見られます。' : '危険な混雑はありませんでした。'}</p>`;
  $('modalActions').innerHTML = `<button class="plain" data-act="close">閉じる</button><button class="primary rim rim-strong" data-act="suggest">おすすめの置き場所を見る</button>`; $('modal').hidden = false;
}
$('modal').onclick = (e) => {
  const go = e.target.closest('[data-goto]'); if (go) { const ed = +go.dataset.goto; $('modal').hidden = true; scene.flyTo(net.mx[ed], net.my[ed], 260, scene.is2D ? 1.5 : 0.8); openInspect(ed); return; }
  const act = e.target.closest('button')?.dataset.act; if (!act && e.target !== $('modal')) return;
  $('modal').hidden = true;
  if (act === 'use' && proposed) { snapshot(); plan = JSON.parse(JSON.stringify(proposed)); plan.open ||= []; commit(); worker.postMessage({ type: 'restart' }); toast('提案を置きました。▶ で確かめられます'); }
  if (act === 'pick' && proposed) openSuggestions(proposed, lastBefore);
  if (act === 'suggest') $('btnSuggest').click();
};

// ---------------------------------------------------------------- data drawer
$('btnData').onclick = () => { renderData(); $('data').hidden = false; };
$('btnHelp').onclick = () => { $('help').hidden = false; };
document.addEventListener('click', (e) => { const c = e.target.closest('[data-close]'); if (!c) return; if (SIDES.includes(c.dataset.close)) closeSide(c.dataset.close); else $(c.dataset.close).hidden = true; if (c.dataset.close === 'help') store.set('helped', '1'); });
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
  <section><h3>警備員と案内の想定</h3>${ASSUME}</section>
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

// ---------------------------------------------------------------- この場所のデータ（なぜ混むのか）
function openInspect(edge) {
  if (edge == null || edge < 0) return;
  inspectEdge = edge; lastInspect = performance.now(); openSide('inspect'); scene.setFocus(edge);
  $('inspBody').innerHTML = `<h2>${placeName(net.mx[edge], net.my[edge])}</h2><p class="muted">データを集めています…</p>`;
  worker.postMessage({ type: 'inspect', edge });
}
const pctOf = (a, b) => (b > 0 ? Math.round(a / b * 100) : 0);
function stack(parts, total) {    // a stacked bar with labels underneath
  const sum = total || parts.reduce((s, p) => s + p[1], 0) || 1;
  return `<div class="stack">${parts.filter((p) => p[1] > 0).map(([n, v, c]) => `<i style="flex:${v};background:${c}" title="${n} ${num(v)}人"></i>`).join('') || '<i style="flex:1;background:var(--line)"></i>'}</div><div class="stackl">${parts.filter((p) => p[1] > 0).map(([n, v, c]) => `<span><em style="background:${c}"></em>${n} ${num(v)}人（${pctOf(v, sum)}%）</span>`).join('') || '<span class="muted">いまは人がいません</span>'}</div>`;
}
function densChart(series, inflow, peakT) {
  const W = 340, H = 130, t0 = cur.start, t1 = Math.max(series.length ? series[series.length - 1][0] : t0 + 3600, t0 + 3600), ymax = Math.max(5.5, ...series.map((p) => p[1] + 0.3));
  const X = (t) => ((t - t0) / (t1 - t0) * W).toFixed(1), Y = (d) => (H - 18 - d / ymax * (H - 26)).toFixed(1);
  const bands = [[0, 1, LEVELS[0].color], [1, 2, LEVELS[1].color], [2, 3.5, LEVELS[2].color], [3.5, 5, LEVELS[3].color], [5, ymax, LEVELS[4].color]]
    .map(([a, b, c]) => `<rect x="0" y="${Y(b)}" width="${W}" height="${(Y(a) - Y(b)).toFixed(1)}" fill="${c}" opacity=".13"/>`).join('');
  const imax = Math.max(10, ...inflow.map((p) => p[1]));
  const bars = inflow.map(([t, v]) => `<rect x="${X(t)}" y="${(H - 18 - v / imax * 22).toFixed(1)}" width="${Math.max(1, W / ((t1 - t0) / 60) - 0.5).toFixed(1)}" height="${(v / imax * 22).toFixed(1)}" fill="currentColor" opacity=".18"/>`).join('');
  const line = series.map((p, i) => `${i ? 'L' : 'M'}${X(p[0])},${Y(p[1])}`).join('');
  const ticks = cur.events.filter(([t]) => t <= t1).map(([t, n]) => `<text x="${X(t)}" y="${H - 4}" font-size="10" text-anchor="middle" fill="currentColor" opacity=".55">${fmt(t)}</text>`).join('');
  return `<svg class="dchart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${bands}${bars}<line x1="0" x2="${W}" y1="${Y(4)}" y2="${Y(4)}" stroke="#e53935" stroke-dasharray="4 3" stroke-width="1"/><text x="${W - 2}" y="${(+Y(4) - 3)}" font-size="10" text-anchor="end" fill="#e53935">危険 4人/㎡</text>${line ? `<path d="${line}" fill="none" stroke="currentColor" stroke-width="2"/>` : ''}${peakT ? `<circle cx="${X(peakT)}" cy="${Y(Math.max(...series.map((p) => p[1]), 0))}" r="3.5" fill="#e53935"/>` : ''}${ticks}</svg>`;
}
function renderInspect(m) {
  const d = m.data, e = m.edge, lv = levelOf(d.dens), cap = Math.round(d.capPerMin), inflow = Math.round(d.inflowPerMin);
  const moving = d.flow.ab + d.flow.ba, minor = moving ? Math.min(d.flow.ab, d.flow.ba) / moving : 0;
  const causes = [];
  if (d.closed) causes.push('通行止めにしています。');
  if (!d.carFree && d.w > 5 && d.wEff < d.w * 0.7) causes.push(`道幅は ${d.w.toFixed(1)}m ありますが、車道が開いているので歩けるのは <b>${d.wEff.toFixed(1)}m</b> だけです。`);
  else causes.push(`道幅 ${d.w.toFixed(1)}m のうち、歩けるのは <b>${d.wEff.toFixed(1)}m</b> です。`);
  if (d.stallCut > 0) causes.push(`露店の分だけ ${d.stallCut.toFixed(1)}m せまくなっています。`);
  if (inflow < 1) causes.push(`ここを通れるのは毎分 <b>約${num(cap)}人</b>。この10分に新しく入ってきた人はほとんどいません。いまいる人がとどまっています。`);
  else causes.push(`ここを通れるのは毎分 <b>約${num(cap)}人</b>。この10分は毎分 <b>約${num(inflow)}人</b> が入ってきました${inflow > cap * 0.85 ? '。<b>通れる量をこえて、あふれています。</b>' : '。'}`);
  if (d.standing >= 16 && d.standing >= d.people * 0.3) causes.push(`<b>${num(d.standing)}人</b> が立ち止まって見物しています（ここにいる人の ${pctOf(d.standing, d.people)}%）。警備員がいると、ここには立ち止まらせません。`);
  if (minor > 0.2 && moving >= 16) causes.push(`向かい合って歩く人が <b>${Math.round(minor * 100)}%</b>。すれ違いで歩く速さが落ちます。`);
  if (d.destNames?.length) causes.push(`いまここにいる人の行き先は ${d.destNames.map(([n, v]) => `${n}（${num(v)}人）`).join('、')}。`);
  if (d.peak >= 2) causes.push(`いちばん混んだのは ${fmt(d.peakT)} の <b>${d.peak.toFixed(1)}人/㎡</b>${d.overMin > 0 ? `。危険な密度（4人/㎡以上）が合計 <b>${Math.round(d.overMin)}分</b> 続きました` : ''}。`);
  if (d.hold) causes.push(`警備員（せき止め）が、${GUARD.HOLD_AT}人/㎡を超えたら手前で止めています。いま <b>${num(d.hold.held)}人</b> が待っています（1人で止めておけるのは約${d.hold.cap}人まで${d.hold.breaks ? `。これまでに <b>${num(d.hold.breaks)}人</b> が押し切って入りました` : ''}）。`);
  if (d.guide) causes.push(`警備員（迂回の案内）が、通る人にすいている道を案内しています。これまで ${num(d.guide.told)}人に声をかけました${d.guide.missed ? `。<b>${num(d.guide.missed)}人</b> には手が回りませんでした` : ''}。`);
  if (d.flowCover > 0) causes.push(`警備員（流れの整理）が、向かい合う流れを左右に分けています${d.flowCover < 1 ? `（この道幅の ${Math.round(d.flowCover * 100)}% だけ。もう1人いると全体に効きます）` : ''}。`);
  if (d.arrow) causes.push(d.staffed ? '誘導の矢印があり、近くに警備員がいるので全員がこの向きに歩きます。' : `誘導の矢印がありますが、近くに警備員がいないので、看板に気づいた人（約${Math.round(GUARD.SIGN_COMPLY * 100)}%）だけが従います。`);
  if (d.guidedShare > 0) causes.push(`このあたりの人のうち、案内に従って歩いている人は <b>${d.guidedShare}%</b>。`);
  const canOpen = !d.carFree && d.w > 5 && d.wEff < d.w * 0.7 && !plan.open.includes(e);
  $('inspBody').innerHTML = `<h2>${d.place || placeName(net.mx[e], net.my[e])}</h2>
    <div class="inow"><div><span>いまの混み具合</span><b style="color:${lv >= 3 ? '#e5484d' : 'inherit'}">${d.dens.toFixed(1)}<small>人/㎡</small></b><em class="chip" style="background:${LEVELS[lv].color}">${LEVELS[lv].name}</em></div><div><span>ここにいる人</span><b>${num(d.people)}<small>人</small></b></div><div><span>${fmt(m.t)}</span></div></div>
    <h3>時間ごとの混み具合</h3>${densChart(d.series || [], d.inflow || [], d.peakT)}<p class="muted" style="margin:2px 0 0">線＝混み具合、灰色の棒＝1分あたりに入ってきた人</p>
    <h3>なぜ混むのか</h3><ul class="causes">${causes.map((c) => `<li>${c}</li>`).join('')}</ul>
    <h3>道の幅</h3><div class="wbar"><i style="width:100%"></i><b style="width:${Math.min(100, d.wEff / Math.max(d.w, d.wEff) * 100).toFixed(0)}%"></b></div><div class="stackl"><span><em style="background:#1d1d1f"></em>歩ける幅 ${d.wEff.toFixed(1)}m</span><span><em style="background:var(--line)"></em>道幅 ${d.w.toFixed(1)}m</span></div>
    <h3>行き先</h3>${stack([['駅', d.dest.station, '#3d7bff'], ['会場・見物', d.dest.venue, '#f5891f'], ['駐車場', d.dest.parking, '#8e44ad'], ['家', d.dest.home, '#2fb36d']])}
    <h3>来た方法</h3>${stack([['電車', d.origin.train, '#3d7bff'], ['車', d.origin.car, '#8e44ad'], ['歩き', d.origin.walk, '#2fb36d']])}
    <div class="actions"><button class="plain" data-iact="look">ここを見る</button>${canOpen ? '<button class="plain" data-iact="open">この通りを開放</button>' : ''}<button class="plain" data-iact="flow">ここで流れを整理</button><button class="primary rim rim-strong" data-iact="guide">手前の分かれ道で案内</button></div>`;
}
$('inspBody').onclick = (ev) => {
  const a = ev.target.closest('[data-iact]')?.dataset.iact, e = inspectEdge; if (!a || e < 0) return;
  if (a === 'look') scene.flyTo(net.mx[e], net.my[e], 220, scene.is2D ? 1.5 : 0.8);
  if (a === 'flow') { placeGuardOnEdge(e, { x: net.mx[e], y: net.my[e] }, 'flow'); toast('流れを整理する警備員を置きました'); }
  if (a === 'guide') { placeGuide(e); toast('案内の警備員を、手前の分かれ道に置きました'); }
  if (a === 'open') { snapshot(); for (const f of streetOf(e)) if (!plan.open.includes(f)) plan.open.push(f); commit(); toast('車を止めて歩行者に開放しました'); }
  lastInspect = 0;
};

// ---------------------------------------------------------------- 学習して最適化（計算を重ねて案を良くしていく）
let learning = false, learnPlan = null, learnPreview = false, learnHist = [], learnBase = 0, learnIters = 40;
const learnKey = () => `learn:${cur.id}:${cur.total}`;
function savedLearn() { try { return JSON.parse(store.get(learnKey()) || 'null'); } catch { return null; } }
function showSaved() { const sv = savedLearn(); $('lgSaved').textContent = sv ? `前回までに ${sv.iters}回 学習済み（${new Date(sv.date).toLocaleDateString('ja-JP')}）。いちばん良い案は危険 −${sv.drop}%。「学習を始める」で続きから学習します。` : 'まだ学習していません。'; }
$('btnLearn').onclick = () => { setPlaying(false); worker.postMessage({ type: 'pause' }); setTool(null); openSide('learn'); showSaved(); };
$('lgGuards').oninput = () => { $('lgN').textContent = `${$('lgGuards').value}人`; };
$('lgIters').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; learnIters = +b.dataset.n; for (const x of b.parentNode.children) x.classList.toggle('on', x === b); };
$('lgStart').onclick = () => {
  if (learning) { worker.postMessage({ type: 'learn-stop' }); $('lgStart').textContent = '止めています…'; return; }
  const sv = savedLearn(); learning = true; learnHist = []; $('lgLive').hidden = false; $('lgLog').innerHTML = ''; $('lgVal').innerHTML = '';
  $('lgStart').textContent = '止める'; $('lgIter').textContent = '0'; showProgress('学習の準備をしています', 0.02);
  worker.postMessage({ type: 'learn', guards: +$('lgGuards').value, iters: learnIters, start: sv?.plan || null });
};
function onLearnProgress(m) {
  showProgress(); learnBase = m.base; learnHist = m.history; learnPlan = m.plan;
  const drop = m.base > 0 ? Math.round((1 - m.best / m.base) * 100) : 0;
  $('lgBest').innerHTML = `危険 −${drop}<small>%</small>`; $('lgIter').innerHTML = `${m.iter}<small>/${m.iters}</small>`; $('lgTime').innerHTML = `${(m.time / 1000).toFixed(1)}<small>秒</small>`;
  // chart: best score so far against the run without measures
  const W = 340, H = 120, n = Math.max(m.iters, m.history.length), mx = Math.max(m.base, ...m.history) * 1.05 || 1;
  const X = (i) => (i / Math.max(1, n - 1) * W).toFixed(1), Y = (v) => (H - 8 - v / mx * (H - 20)).toFixed(1);
  $('lgChart').innerHTML = `<line x1="0" x2="${W}" y1="${Y(m.base)}" y2="${Y(m.base)}" stroke="#e53935" stroke-dasharray="4 3"/><text x="4" y="${+Y(m.base) - 4}" font-size="11" fill="#e53935">対策なし</text>
    <path d="${m.history.map((v, i) => `${i ? 'L' : 'M'}${X(i)},${Y(v)}`).join('')}" fill="none" stroke="url(#lgGrad)" stroke-width="3" stroke-linejoin="round"/>
    <defs><linearGradient id="lgGrad" gradientUnits="userSpaceOnUse" x1="0" x2="${W}" y1="0" y2="0"><stop offset="0" stop-color="#ff4fa3"/><stop offset=".5" stop-color="#a35cff"/><stop offset="1" stop-color="#3d7bff"/></linearGradient></defs>
    <circle cx="${X(m.history.length - 1)}" cy="${Y(m.best)}" r="4.5" fill="#3d7bff"/><text x="${W - 4}" y="14" font-size="11" text-anchor="end" fill="currentColor" opacity=".6">くり返すほど下がる＝危険が減る</text>`;
  const li = document.createElement('li'); li.className = m.accepted ? 'ok' : ''; li.innerHTML = `<b>${m.accepted ? '採用' : '見送り'}</b>${m.move}`;
  $('lgLog').prepend(li); while ($('lgLog').children.length > 14) $('lgLog').lastChild.remove();
  if (m.accepted) { learnPreview = true; scene.showPlan(m.plan); }
}
function onLearnDone(m) {
  learning = false; showProgress(); $('lgStart').textContent = '続けて学習する';
  if (m.cancelled) { toast('場面か人数が変わったので、学習の結果は保存しませんでした'); return; }
  learnPlan = m.plan;
  const sv = savedLearn(), drop = m.base > 0 ? Math.round((1 - m.best / m.base) * 100) : 0;
  if (!sv || m.best <= sv.best) store.set(learnKey(), JSON.stringify({ plan: m.plan, best: m.best, base: m.base, drop, iters: (sv?.iters || 0) + m.iters, date: Date.now() }));
  else store.set(learnKey(), JSON.stringify({ ...sv, iters: sv.iters + m.iters, date: Date.now() }));
  showSaved(); toast('学習の結果を保存しました');
}
$('lgUse').onclick = () => { if (!learnPlan) return; snapshot(); plan = JSON.parse(JSON.stringify(learnPlan)); plan.open ||= []; plan.closed ||= []; learnPreview = false; commit(); worker.postMessage({ type: 'restart' }); toast('学習した案を置きました'); };
$('lgCheck').onclick = () => { if (learning) { toast('学習中です。「止める」を押してから確かめてください'); return; } const p = learnPlan || plan; showProgress('効果を確かめています', 0); worker.postMessage({ type: 'validate', plan: p, seeds: 4 }); };
function renderValidate(m) {
  const max = Math.max(1, ...m.runs.flatMap((r) => [r.before.dangerPeakPeople, r.after.dangerPeakPeople]));
  const pct = (v) => `${v > 0 ? '−' : '+'}${Math.abs(Math.round(v))}%`, c = m.cost || {};
  const label = (r, i) => (r.scale === 1 ? `${i + 1}回目<small>乱数 ${i + 1}</small>` : `${r.scale < 1 ? '少ない日' : '多い日'}<small>${num(r.visitors)}人</small>`);
  $('lgVal').innerHTML = `<div class="val"><p class="verdict" style="font-size:16px">来る人の動き（乱数）と人数（${m.runs.filter((r) => r.scale !== 1).map((r) => `${Math.round(r.scale * 100)}%`).join('・')}）を変えて ${m.runs.length}回 計算すると、<b>${m.better}回</b>で危険な混雑の中にいる人が減りました。平均 <b>${pct(m.drop.mean)}</b>、いちばん効かなかった回で <b>${pct(m.drop.min)}</b>。危険な中にいた時間の合計（人・分）は平均 <b>${pct(m.dropMin.mean)}</b>。</p>
    ${m.runs.map((r, i) => `<div class="vrow2"><span>${label(r, i)}</span><div><i class="b" style="width:${(r.before.dangerPeakPeople / max * 100).toFixed(0)}%"></i><i class="a" style="width:${(r.after.dangerPeakPeople / max * 100).toFixed(0)}%"></i></div><em>${num(r.before.dangerPeakPeople)} → ${num(r.after.dangerPeakPeople)}人</em></div>`).join('')}
    <div class="stackl"><span><em style="background:#e53935"></em>対策なし</span><span><em style="background:#3d7bff"></em>この案</span></div>
    <h3>そのかわりに（平均）</h3><ul class="causes">
      <li>待たされた時間 <b>${c.waitMin >= 0 ? '+' : '−'}${num(Math.abs(c.waitMin || 0))}人・分</b>${c.holdMin ? `（警備員が止めた分 ${num(c.holdMin)}人・分）` : ''}</li>
      <li>遠回り <b>${c.detourM >= 0 ? '+' : '−'}${num(Math.abs(c.detourM || 0))}m</b>／人</li>
      <li>案内に従った人 <b>${num(c.guided || 0)}人</b>${c.holdBreak ? `／警備員を押し切った人 いちばん多い回で <b>${num(c.holdBreak)}人</b>` : ''}</li>
      ${m.moved?.length ? `<li>混雑が移った場所：${m.moved.filter((x, i, a) => a.findIndex((y) => placeName(y.x, y.y) === placeName(x.x, x.y)) === i).map((x) => `${placeName(x.x, x.y)}（${x.peak.toFixed(1)}人/㎡、${x.runs}/${m.runs.length}回）`).join('、')}</li>` : '<li>混雑がほかの場所へ移って新しく混む所は、ありませんでした</li>'}
    </ul></div>`;
}

// ---------------------------------------------------------------- render loop
const needle = $('compass').querySelector('svg');
let lastT = performance.now();
function loop(now) {
  const dt = Math.min(0.05, (now - lastT) / 1000); lastT = now;
  stepTweens(dt); stepHold(dt);
  scene.stepFireworks(dt, cur?.id === 'yassa' && lastFrame && lastFrame.t >= 72000 && lastFrame.t < 74400);
  scene.render();
  needle.style.transform = `rotate(${scene.view.yaw}rad)`;
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);
