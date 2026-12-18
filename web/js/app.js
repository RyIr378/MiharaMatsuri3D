// App controller: loads the town, starts the simulation worker, and wires the 3D map to the panels and tools.
import { Net } from './sim/core.js';
import { MapScene, LEVELS } from './scene.js';
import { DATA_IDEAS, insights } from './data-ideas.js';

const $ = (id) => document.getElementById(id);
const fmt = (t) => `${Math.floor(t / 3600)}:${String(Math.floor(t / 60) % 60).padStart(2, '0')}`;
const num = (v) => Math.round(v).toLocaleString('ja-JP');
const store = { get(k) { try { return localStorage.getItem(k); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch {} } };

const city = await (await fetch('data/mihara/city.json')).json();
const net = new Net(city);
const scene = new MapScene($('map'), $('labels'), city, net);
const worker = new Worker(new URL('./sim/worker.js', import.meta.url), { type: 'module' });

let scenarios = [], cur = null, playing = false, speed = 90, lastFrame = null, P = 8;
let plan = { guards: [], arrows: [], closed: [], open: [] }; const history = [];
let tool = null, layers = { counts: false, pop: false, flow: false, flowKey: '202002_0_0' }, imported = [];

// ---------------------------------------------------------------- legend
$('legend').innerHTML = LEVELS.map((l, i) => `<li><i style="background:${l.color}"></i><span>${l.name}</span><em>${i === 0 ? '1人/㎡まで' : i === LEVELS.length - 1 ? `${LEVELS[i - 1].max}人/㎡〜` : `${LEVELS[i - 1].max}〜${l.max}人/㎡`}</em></li>`).join('');
const levelOf = (d) => LEVELS.findIndex((l) => d < l.max);

// ---------------------------------------------------------------- worker
worker.onmessage = (ev) => {
  const m = ev.data;
  if (m.type === 'ready') { scenarios = m.scenarios; P = m.P; buildSceneButtons(); selectScenario(store.get('scenario') || 'yassa'); $('loading').classList.add('done'); if (!store.get('helped')) $('help').hidden = false; }
  else if (m.type === 'frame') onFrame(m);
  else if (m.type === 'progress') showProgress(m.label, m.f);
  else if (m.type === 'result') { setPlaying(false); showRun(m.summary, m.series); }
  else if (m.type === 'compare') { showProgress(); showCompare(m.before, m.after, plan, false); }
  else if (m.type === 'proposal') { showProgress(); showCompare(m.before, m.after, m.plan, true); }
};
worker.postMessage({ type: 'init', city });

function buildSceneButtons() {
  $('scenes').innerHTML = scenarios.map((s) => `<button data-id="${s.id}">${s.short}<small>${s.season}</small></button>`).join('');
  $('scenes').onclick = (e) => { const b = e.target.closest('button'); if (b) selectScenario(b.dataset.id); };
}
function selectScenario(id) {
  cur = scenarios.find((s) => s.id === id) || scenarios[0]; store.set('scenario', cur.id);
  for (const b of $('scenes').children) b.classList.toggle('on', b.dataset.id === cur.id);
  setPlaying(false); plan = { guards: [], arrows: [], closed: [], open: [] }; history.length = 0; refreshPlan(false);
  worker.postMessage({ type: 'load', id: cur.id, plan });
  scene.showScenario(cur);
  $('visRange').value = cur.total; $('visN').textContent = `${(cur.total / 10000).toFixed(cur.total % 10000 ? 1 : 0)}万人`;
  $('visNote').textContent = cur.note;
  $('events').innerHTML = cur.events.map(([t, name]) => `<span style="left:${((t - cur.start) / (cur.end - cur.start) * 100).toFixed(1)}%">${name}</span>`).join('');
  layers.counts = cur.id === 'holiday'; scene.showCounts(city.counts, null, layers.counts);
  scene.setTime(cur.start, cur.season); document.body.classList.toggle('night', scene.night > 0.6);
  scene.goal = { ...scene.goal, ...(cur.id === 'shinmei' ? { tx: -330, tz: -170, dist: 900 } : cur.id === 'holiday' ? { tx: -150, tz: 260, dist: 1700 } : { tx: -200, tz: 260, dist: 1450 }) };
}

// ---------------------------------------------------------------- frames
const hotLabels = [];
function onFrame(m) {
  lastFrame = m;
  scene.setDensity(m.dens);
  scene.setPeople(m.pos, $('tgPeople').classList.contains('on') ? m.n : 0);
  $('clock').textContent = fmt(m.t);
  const ev = [...cur.events].reverse().find(([t]) => m.t >= t); $('clockNote').textContent = m.done ? '終わり' : ev ? ev[1] : '開始前';
  if (!dragTime) $('time').value = Math.round((m.t - cur.start) / (cur.end - cur.start) * 1000);
  $('stPeople').innerHTML = `${num(m.people)}<small>人</small>`;
  $('stQueue').innerHTML = `${num(m.queue)}<small>人</small>`;
  $('stMax').innerHTML = `${m.m.maxDens.toFixed(1)}<small>人/㎡</small>`;
  scene.setTime(m.t, cur.season); document.body.classList.toggle('night', scene.night > 0.6);
  // hot spots: list and tags on the map
  scene.clearLabels('hot');
  $('hotList').innerHTML = m.hot.length ? m.hot.slice(0, 3).map((h, i) => { const lv = levelOf(h.d); return `<li><button data-x="${h.x}" data-y="${h.y}"><i style="background:${LEVELS[lv].color}"></i><span>${placeName(h.x, h.y)}<br><small class="muted">道幅 ${net.w[h.e].toFixed(1)}m</small></span><b>${h.d.toFixed(1)}人/㎡</b></button></li>`; }).join('') : '<li class="muted">いまは混んでいる場所はありません</li>';
  const tagged = [];
  for (const h of m.hot) { const lv = levelOf(h.d); if (lv < 2 || tagged.length >= 4 || tagged.some((t) => Math.hypot(t.x - h.x, t.y - h.y) < 90)) continue; tagged.push(h); scene.addLabel(`${LEVELS[lv].name} ${h.d.toFixed(1)}人/㎡`, h.x, h.y, `lbl lbl-hot c${lv}`, 8 + h.d * 5, 'hot'); }
  if (layers.counts && cur.id === 'holiday') scene.showCounts(city.counts, m.counts, true);
}
$('hotList').onclick = (e) => { const b = e.target.closest('button'); if (b) scene.flyTo(+b.dataset.x, +b.dataset.y, 260, 0.8); };
const townLabels = city.labels.filter((l) => [800, 422, 881, 673].includes(l[3]));
function placeName(x, y) {      // the nearest town block, or a landmark when it is really close
  let best = '', bd = Infinity; for (const [n, lx, ly, cat] of townLabels) { const d = Math.hypot(lx / 10 - x, ly / 10 - y) + (cat === 800 ? 0 : 70); if (d < bd) { bd = d; best = n; } }
  return `${best.replace('三原駅', 'JR三原駅')}あたり`;
}

// ---------------------------------------------------------------- time controls
function setPlaying(on) { playing = on; $('btnPlay').classList.toggle('on', on); $('btnPlay').setAttribute('aria-label', on ? '一時停止' : '再生'); }
$('btnPlay').onclick = () => { if (playing) { worker.postMessage({ type: 'pause' }); setPlaying(false); } else { worker.postMessage({ type: 'play', speed }); setPlaying(true); } };
document.querySelector('.speeds').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; speed = +b.dataset.speed; for (const x of b.parentNode.children) x.classList.toggle('on', x === b); worker.postMessage({ type: 'speed', speed }); };
let dragTime = false;
$('time').addEventListener('input', () => { dragTime = true; $('clock').textContent = fmt(cur.start + $('time').value / 1000 * (cur.end - cur.start)); });
$('time').addEventListener('change', () => { dragTime = false; setPlaying(false); worker.postMessage({ type: 'seek', t: cur.start + $('time').value / 1000 * (cur.end - cur.start) }); });
$('visRange').addEventListener('input', () => { const v = +$('visRange').value; $('visN').textContent = `${(v / 10000).toFixed(v % 10000 ? 1 : 0)}万人`; });
$('visRange').addEventListener('change', () => { cur.total = +$('visRange').value; setPlaying(false); worker.postMessage({ type: 'total', total: cur.total }); worker.postMessage({ type: 'restart' }); });
document.querySelector('.show').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; b.classList.toggle('on'); b.setAttribute('aria-pressed', b.classList.contains('on')); if (b.id === 'tgWall') scene.setWalls(b.classList.contains('on')); if (b.id === 'tgPeople' && lastFrame) scene.setPeople(lastFrame.pos, b.classList.contains('on') ? lastFrame.n : 0); };

// views
const VIEWS = { top: { pitch: 1.5, dist: 1500 }, tilt: { pitch: 0.85, dist: 900 }, eye: { pitch: 0.16, dist: 60 } };
document.querySelector('.views').onclick = (e) => { const b = e.target.closest('button'); if (b) Object.assign(scene.goal, VIEWS[b.dataset.view]); };

// ---------------------------------------------------------------- camera controls (game-like)
const canvas = $('map'); let drag = null;
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  const p = scene.pickGround(e.clientX, e.clientY);
  drag = { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, btn: e.button, shift: e.shiftKey, ground: p, toolDrag: tool && e.button === 0 && !e.shiftKey, painted: new Set() };
});
canvas.addEventListener('pointermove', (e) => {
  if (!drag) { if (tool) hoverHint(e); return; }
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y; drag.x = e.clientX; drag.y = e.clientY;
  if (drag.toolDrag) { if (tool === 'arrow') paintArrow(e); return; }
  if (drag.btn === 2 || drag.shift) { scene.goal.yaw -= dx * 0.006; scene.goal.pitch = Math.max(0.12, Math.min(1.52, scene.goal.pitch + dy * 0.005)); }
  else if (drag.ground) { const p = scene.pickGround(e.clientX, e.clientY); if (p) { scene.goal.tx -= p.x - drag.ground.x; scene.goal.tz += p.y - drag.ground.y; scene.view.tx = scene.goal.tx; scene.view.tz = scene.goal.tz; scene.applyView(); drag.ground = scene.pickGround(e.clientX, e.clientY); } }
});
canvas.addEventListener('pointerup', (e) => {
  if (!drag) return; const moved = Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy);
  if (drag.toolDrag && (moved < 8 || tool !== 'arrow')) useTool(e);
  if (drag.toolDrag && tool === 'arrow' && drag.painted.size) commit();
  drag = null;
});
canvas.addEventListener('wheel', (e) => {
  e.preventDefault(); const f = Math.exp(e.deltaY * 0.0012), g = scene.goal, p = scene.pickGround(e.clientX, e.clientY);
  const nd = Math.max(25, Math.min(4500, g.dist * f)), k = 1 - nd / g.dist; g.dist = nd;
  if (p) { g.tx += (p.x - g.tx) * k; g.tz += (-p.y - g.tz) * k; }
}, { passive: false });
canvas.addEventListener('dblclick', (e) => { const p = scene.pickGround(e.clientX, e.clientY); if (p) scene.flyTo(p.x, p.y, Math.max(80, scene.goal.dist * 0.45), scene.goal.pitch); });
addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT') return; const g = scene.goal, s = g.dist * 0.05, c = Math.cos(g.yaw), n = Math.sin(g.yaw);
  const k = e.key.toLowerCase();
  if (k === 'arrowup' || k === 'w') { g.tx -= n * s; g.tz -= c * s; } else if (k === 'arrowdown' || k === 's') { g.tx += n * s; g.tz += c * s; }
  else if (k === 'arrowleft' || k === 'a') { g.tx -= c * s; g.tz += n * s; } else if (k === 'arrowright' || k === 'd') { g.tx += c * s; g.tz -= n * s; }
  else if (k === 'q') g.yaw += 0.1; else if (k === 'e') g.yaw -= 0.1; else if (k === 'r') g.pitch = Math.min(1.52, g.pitch + 0.06); else if (k === 'f') g.pitch = Math.max(0.12, g.pitch - 0.06);
  else if (k === '+' || k === '=') g.dist = Math.max(25, g.dist * 0.85); else if (k === '-') g.dist = Math.min(4500, g.dist / 0.85);
  else if (k === ' ') { e.preventDefault(); $('btnPlay').click(); } else if (k === 'escape') setTool(null);
  else return;
});

// ---------------------------------------------------------------- tools
const HINT = { guard: '道をクリックすると警備員が立ちます（まわり約20mの人の流れを整えます）', arrow: '道をなぞると、その向きに誘導の矢印が引けます', close: '道をクリックすると通行止めになります', open: 'クリックした通りの車を止めて、道全体を歩けるようにします', erase: '消したい物をクリックしてください' };
function setTool(t) { tool = tool === t ? null : t; for (const b of document.querySelectorAll('.tool')) b.classList.toggle('on', b.dataset.tool === tool); $('hint').hidden = !tool; if (tool) $('hint').textContent = HINT[tool]; canvas.style.cursor = tool ? 'crosshair' : ''; }
document.querySelector('.dock').addEventListener('click', (e) => { const b = e.target.closest('.tool'); if (b) setTool(b.dataset.tool); });
function snapshot() { history.push(JSON.stringify(plan)); if (history.length > 50) history.shift(); }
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
function useTool(e) {
  const p = scene.pickGround(e.clientX, e.clientY); if (!p) return;
  const edge = net.nearestEdge(p.x, p.y, 30);
  if (tool === 'erase') return erase(p);
  if (edge < 0) { flash('道の上をクリックしてください'); return; }
  snapshot();
  if (tool === 'guard') { const d = [0, 0]; const s = projOnEdge(edge, p); const [x, y] = net.pointAt(edge, s, d); plan.guards.push({ x, y }); }
  else if (tool === 'close') { if (!plan.closed.includes(edge)) plan.closed.push(edge); }
  else if (tool === 'open') { for (const f of streetOf(edge)) if (!plan.open.includes(f)) plan.open.push(f); }
  else if (tool === 'arrow') { const toStation = Math.hypot(net.nx[net.eb[edge]], net.ny[net.eb[edge]]) < Math.hypot(net.nx[net.ea[edge]], net.ny[net.ea[edge]]) ? 1 : -1; setArrow(edge, toStation); }
  commit();
}
function projOnEdge(e, p) { let best = 0, bd = Infinity; for (let s = 0; s <= net.len[e]; s += 1) { const [x, y] = net.pointAt(e, s); const d = Math.hypot(x - p.x, y - p.y); if (d < bd) { bd = d; best = s; } } return best; }
function setArrow(e, dir) { plan.arrows = plan.arrows.filter((a) => a[0] !== e); plan.arrows.push([e, dir, null, null]); }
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
function hoverHint() {}
$('btnUndo').onclick = () => { const s = history.pop(); if (s) { plan = JSON.parse(s); commit(); } };
$('btnClear').onclick = () => { if (!plan.guards.length && !plan.arrows.length && !plan.closed.length && !plan.open.length) return; snapshot(); plan = { guards: [], arrows: [], closed: [], open: [] }; commit(); };
function flash(t) { $('hint').hidden = false; $('hint').textContent = t; clearTimeout(flash.t); flash.t = setTimeout(() => { if (tool) $('hint').textContent = HINT[tool]; else $('hint').hidden = true; }, 1800); }

// ---------------------------------------------------------------- propose & compare
$('btnPropose').onclick = () => { setPlaying(false); worker.postMessage({ type: 'pause' }); showProgress('対策なしで計算中', 0); worker.postMessage({ type: 'propose' }); };
$('btnCompare').onclick = () => {
  if (!plan.guards.length && !plan.arrows.length && !plan.closed.length && !plan.open.length) { flash('先に道具で対策を置くか、「おまかせ提案」を押してください'); return; }
  setPlaying(false); worker.postMessage({ type: 'pause' }); showProgress('対策なしで計算中', 0); worker.postMessage({ type: 'compare', after: plan });
};
function showProgress(label, f) {
  if (f == null || f >= 1 && !label) { $('progress').hidden = true; return; }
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
  const cls = Math.abs(diff) < (k === 'maxDens' ? 0.05 : 1) ? 'same' : diff < 0 ? 'good' : 'bad';
  const v = (x) => (k === 'maxDens' ? x.toFixed(1) : num(x));
  return `<div class="card"><span>${name}</span><div class="v"><s>${v(va)}</s>→<b>${v(vb)}</b><small>${unit}</small></div><div class="d ${cls}">${cls === 'same' ? 'ほぼ同じ' : cls === 'good' ? `${pct}% 減りました` : `${-pct}% 増えました`}</div><small class="muted">${note}</small></div>`;
}
function chartSVG(sa, sb) {
  const W = 800, H = 150, t0 = cur.start, t1 = cur.end, max = Math.max(10, ...sa.map((s) => s[2]), ...sb.map((s) => s[2]));
  const path = (s) => s.map((r, i) => `${i ? 'L' : 'M'}${((r[0] - t0) / (t1 - t0) * W).toFixed(1)},${(H - 18 - r[2] / max * (H - 30)).toFixed(1)}`).join('');
  const ticks = cur.events.map(([t, n]) => `<text x="${((t - t0) / (t1 - t0) * W).toFixed(0)}" y="${H - 2}" font-size="12" text-anchor="middle" fill="currentColor" opacity=".6">${fmt(t)}</text>`).join('');
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><path d="${path(sa)}" fill="none" stroke="#e53935" stroke-width="2.5"/><path d="${path(sb)}" fill="none" stroke="#0b63ce" stroke-width="2.5"/>${ticks}<text x="6" y="14" font-size="13" fill="currentColor">危険な混雑の中にいる人（赤：対策なし　青：対策あり）</text></svg>`;
}
let proposed = null;
function showCompare(before, after, p, isProposal) {
  proposed = isProposal ? p : null;
  const a = before.summary, b = after.summary;
  const n = p.guards.length, ar = p.arrows.length, op = (p.open || []).length, cl = (p.closed || []).length;
  const drop = a.dangerPeakPeople ? Math.round((1 - b.dangerPeakPeople / a.dangerPeakPeople) * 100) : 0;
  $('modalBody').innerHTML = `<h2>${isProposal ? 'おまかせ提案の結果' : '対策の前と後'}</h2>
    <p class="verdict">${isProposal ? `警備員 <b>${n}人</b>、帰り道の誘導の矢印 <b>${ar}区間</b>、車を止めて歩行者に開放 <b>${op}区間</b> を置くと、` : `置いた対策（警備員 ${n}人・矢印 ${ar}区間・通行止め ${cl}か所・開放 ${op}区間）で、`}
    危険な混雑の中にいる人が、いちばん多いときで <b>${num(a.dangerPeakPeople)}人 → ${num(b.dangerPeakPeople)}人</b>${drop > 0 ? `（${drop}% 減）` : ''}になりました。</p>
    <div class="cmp">${METRICS.map((m) => card(m, a, b)).join('')}</div>${chartSVG(before.series, after.series)}
    <p class="muted">${cur.name}・来る人 ${num(cur.total)}人（想定）で計算。1つの点が ${P}人を表します。結果は計画を考えるための目安で、実際の配置や当日の状況で変わります。</p>`;
  $('modalActions').innerHTML = isProposal ? `<button class="plain" data-act="close">閉じる</button><button class="primary" data-act="use">この提案を地図に置く</button>` : `<button class="primary" data-act="close">閉じる</button>`;
  $('modal').hidden = false;
}
function showRun(s) {
  $('modalBody').innerHTML = `<h2>${cur.short}：最後まで進みました</h2><div class="cmp">${METRICS.map(([k, name, unit, note]) => `<div class="card"><span>${name}</span><div class="v"><b>${k === 'maxDens' ? s[k].toFixed(1) : num(s[k])}</b><small>${unit}</small></div><small class="muted">${note}</small></div>`).join('')}</div>
    <p class="verdict">${s.dangerPeakPeople > 0 ? '赤い所に警備員を置いたり、帰り道を分けたりして、もう一度試してみてください。迷ったら「おまかせ提案」。' : '危険な混雑はありませんでした。'}</p>`;
  $('modalActions').innerHTML = `<button class="primary" data-act="close">閉じる</button>`; $('modal').hidden = false;
}
$('modal').onclick = (e) => {
  const act = e.target.closest('button')?.dataset.act; if (!act && e.target !== $('modal')) return;
  if (act === 'use' && proposed) { snapshot(); plan = JSON.parse(JSON.stringify(proposed)); plan.open ||= []; commit(); worker.postMessage({ type: 'restart' }); }
  $('modal').hidden = true;
};

// ---------------------------------------------------------------- data drawer
$('btnData').onclick = () => { renderData(); $('data').hidden = false; };
$('btnHelp').onclick = () => { $('help').hidden = false; };
document.addEventListener('click', (e) => { const c = e.target.closest('[data-close]'); if (c) { $(c.dataset.close).hidden = true; if (c.dataset.close === 'help') store.set('helped', '1'); } });
function renderData() {
  const st = city.meta.stats, pop = city.pop250.reduce((s, p) => s + p[5], 0), old = city.pop250.reduce((s, p) => s + p[6], 0);
  const rows = city.counts.map((c, i) => `<tr><td>${'①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯'[i]} ${c.name}</td><td>${num(c.weekday[6])}</td><td>${num(c.holiday[6])}</td>${lastFrame && cur.id === 'holiday' ? `<td>${num(lastFrame.counts[i])}</td>` : ''}</tr>`).join('');
  $('dataBody').innerHTML = `<h2>データ</h2>
  <section><h3>この地図と計算に使っている実際のデータ</h3><div class="src">${city.meta.sources.map((s) => `<div><b>${s.name}</b>${dataUse(s.name, st, pop, old)}<br><a href="${s.url}" target="_blank" rel="noopener">${s.url}</a></div>`).join('')}</div></section>
  <section><h3>地図に重ねる</h3><div class="layerbtns">
    <button data-layer="counts" class="${layers.counts ? 'on' : ''}">市の通行量（16地点）</button>
    <button data-layer="pop" class="${layers.pop ? 'on' : ''}">住んでいる人（250m・高齢者の割合）</button>
    <button data-layer="flow" class="${layers.flow ? 'on' : ''}">国の人流（1km・2020年2月 休日の昼）</button>
    <button data-layer="flow8" class="${layers.flow && layers.flowKey === '201908_0_0' ? 'on' : ''}">国の人流（2019年8月 休日の昼）</button></div></section>
  <section><h3>データから分かること</h3><div class="src">${insights(city).map((t) => `<div>${t}</div>`).join('')}</div></section>
  <section><h3>市の通行量調査（令和2年11月・8〜19時）</h3><table class="cnt"><tr><th>地点</th><th>平日</th><th>休日</th>${lastFrame && cur.id === 'holiday' ? '<th>計算</th>' : ''}</tr>${rows}</table>
  <p class="muted">16地点の合計は、計算でも市の調査（休日 17,871人）に近くなるように合わせています。地点ごとの差は、人がどこからどこへ行くかのデータが無いためで、そのデータがあれば地点ごとにも合わせられます。</p></section>
  <section><h3>計った人数を読み込む（CSV）</h3><p class="muted">「名前,緯度,経度,人数」の順のCSVを、この下に置くと柱で表示します（カメラやセンサーの人数など）。</p><input type="file" id="csv" accept=".csv,text/csv"></section>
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
    scene.showImported(imported, true); flash(`${imported.length}地点を読み込みました`);
  };
}
function dataUse(name, st, pop, old) {
  if (name.includes('ベクトルタイル')) return `建物 ${num(st.buildings)}棟、歩ける道 ${num(st.edges)}区間。道幅は「道路縁」の線から ${num(st.widthMeasured)}本を実測し、残り ${num(st.widthFromClass)}本は幅員の区分から。`;
  if (name.includes('標高')) return '地形（北側の山、港の低い土地）と、建物・道の高さの基準に使っています。';
  if (name.includes('国勢調査')) return `250mメッシュ ${city.pop250.length}区画に ${num(pop)}人（65歳以上 ${num(old)}人、${Math.round(old / pop * 100)}%）。歩いて来る人の出発地と、歩くのがゆっくりな人の割合に使っています。`;
  if (name.includes('人流オープンデータ')) return `1kmメッシュ ${city.flow1km.length}区画 × 2019〜2021年の各月・平日/休日・昼/深夜の滞在人口。`;
  if (name.includes('三原市')) return '16地点の歩行者・自転車の数（平成26年〜令和2年、平日と休日）。ふだんの休日の計算を合わせるのに使っています。';
  return '';
}

// ---------------------------------------------------------------- render loop
function loop() { scene.stepFireworks(scene.dtLast || 0.016, cur?.id === 'yassa' && lastFrame && lastFrame.t >= 72000 && lastFrame.t < 74400); scene.render(); requestAnimationFrame(loop); }
loop();
