// Build the city data used by the app from real open data (run once; output is committed).
//
//   node tools/build-city.mjs            -> web/data/mihara/city.json
//
// Sources (downloaded into raw/ by the fetch scripts, see README):
//   国土地理院 ベクトルタイル（experimental_bvmap z16）: 建物, 道路中心線（幅員区分）, 道路縁, 鉄道, 水域, 注記
//   国土地理院 標高タイル（dem5a_png z15）
//   e-Stat 2020年国勢調査 250mメッシュ人口（T001142）
//   国土交通省 全国の人流オープンデータ 1kmメッシュ（monthly_mdp_mesh1km_34, 2019-2021）
//   三原市 中心市街地 歩行者・自転車通行量調査（第2期中心市街地活性化基本計画 p.21, 16地点, H26-R2）
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import Pbf from 'pbf';
import { VectorTile } from '@mapbox/vector-tile';
import { PNG } from 'pngjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const RAW = path.join(ROOT, 'raw');
const OUT = path.join(ROOT, 'web/data/mihara');
const CFG = {
  name: '三原駅周辺', city: '広島県三原市',
  origin: [34.40054, 133.08317],               // JR三原駅（地理院の注記位置）
  bbox: { W: 133.066, E: 133.100, S: 34.385, N: 34.410 },
};
const [LAT0, LON0] = CFG.origin;
const MX = Math.cos(LAT0 * Math.PI / 180) * 111320, MY = 110574;
const toXY = (lon, lat) => [(lon - LON0) * MX, (lat - LAT0) * MY];
const B = (() => { const [x0, y0] = toXY(CFG.bbox.W, CFG.bbox.S), [x1, y1] = toXY(CFG.bbox.E, CFG.bbox.N); return { x0, y0, x1, y1 }; })();
const inB = (x, y, m = 0) => x >= B.x0 - m && x <= B.x1 + m && y >= B.y0 - m && y <= B.y1 + m;
const dm = (v) => Math.round(v * 10);          // store metres as decimetre ints

// ---------------------------------------------------------------- vector tiles
const EXT = 4096;
function tileToXY(z, tx, ty, px, py) {
  const n = 2 ** z, lon = (tx + px / EXT) / n * 360 - 180;
  const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (ty + py / EXT) / n))) * 180 / Math.PI;
  return toXY(lon, lat);
}
function clipPoly(ring) {               // Sutherland-Hodgman against the tile square
  let pts = ring;
  for (const [ax, sgn] of [[0, 1], [0, -1], [1, 1], [1, -1]]) {
    const lim = sgn > 0 ? 0 : EXT, ins = (p) => sgn > 0 ? p[ax] >= lim : p[ax] <= lim;
    const out = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      const ia = ins(a), ib = ins(b);
      if (ia) out.push(a);
      if (ia !== ib) { const t = (lim - a[ax]) / (b[ax] - a[ax]); out.push([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]); }
    }
    pts = out; if (!pts.length) break;
  }
  return pts;
}
function clipLine(line) {               // Liang-Barsky per segment, returns pieces
  const pieces = []; let cur = null;
  for (let i = 0; i + 1 < line.length; i++) {
    let [x0, y0] = line[i], [x1, y1] = line[i + 1], t0 = 0, t1 = 1; const dx = x1 - x0, dy = y1 - y0; let ok = true;
    for (const [p, q] of [[-dx, x0], [dx, EXT - x0], [-dy, y0], [dy, EXT - y0]]) {
      if (p === 0) { if (q < 0) { ok = false; break; } continue; }
      const r = q / p; if (p < 0) { if (r > t1) { ok = false; break; } if (r > t0) t0 = r; } else { if (r < t0) { ok = false; break; } if (r < t1) t1 = r; }
    }
    if (!ok) { cur = null; continue; }
    const a = [x0 + t0 * dx, y0 + t0 * dy], b = [x0 + t1 * dx, y0 + t1 * dy];
    if (!cur || t0 > 0) { cur = [a]; pieces.push(cur); }
    cur.push(b); if (t1 < 1) cur = null;
  }
  return pieces.filter((p) => p.length > 1);
}
const area2 = (r) => { let s = 0; for (let i = 0; i < r.length; i++) { const a = r[i], b = r[(i + 1) % r.length]; s += a[0] * b[1] - b[0] * a[1]; } return s / 2; };

const L = { bld: [], cl: [], edge: [], rail: [], water: [], coast: [], river: [], label: [] };
for (const f of fs.readdirSync(path.join(RAW, 'bv'))) {
  const [z, tx, ty] = f.replace('.pbf', '').split('_').map(Number);
  const t = new VectorTile(new Pbf(fs.readFileSync(path.join(RAW, 'bv', f))));
  const conv = (pts) => pts.map((p) => tileToXY(z, tx, ty, p[0], p[1]));
  const each = (name, fn) => { const l = t.layers[name]; if (l) for (let i = 0; i < l.length; i++) fn(l.feature(i)); };
  each('building', (ft) => {
    const rings = ft.loadGeometry().map((r) => r.map((p) => [p.x, p.y]));
    for (const r of rings) { if (area2(r) <= 0) continue; const c = clipPoly(r.slice(0, -1)); if (c.length >= 3) L.bld.push({ ring: conv(c), ft: ft.properties.ftCode }); }
  });
  each('road', (ft) => {
    const p = ft.properties, code = p.ftCode;
    for (const g of ft.loadGeometry()) for (const piece of clipLine(g.map((q) => [q.x, q.y]))) {
      const pts = conv(piece);
      if (code >= 2700 && code < 2800) L.cl.push({ pts, rank: p.rnkWidth ?? 6, ctg: p.rdCtg, lv: p.lvOrder || 0, w: p.Width, code });
      else if (code >= 2200 && code < 2300) L.edge.push(pts);
    }
  });
  each('railway', (ft) => { if (ft.properties.ftCode >= 2800 && ft.properties.ftCode < 2900) for (const g of ft.loadGeometry()) for (const piece of clipLine(g.map((q) => [q.x, q.y]))) L.rail.push({ pts: conv(piece), st: ft.properties.railState }); });
  each('waterarea', (ft) => { for (const r of ft.loadGeometry()) { const rr = r.map((p) => [p.x, p.y]); if (area2(rr) <= 0) continue; const c = clipPoly(rr.slice(0, -1)); if (c.length >= 3) L.water.push(conv(c)); } });
  each('coastline', (ft) => { for (const g of ft.loadGeometry()) for (const piece of clipLine(g.map((q) => [q.x, q.y]))) L.coast.push(conv(piece)); });
  each('river', (ft) => { for (const g of ft.loadGeometry()) for (const piece of clipLine(g.map((q) => [q.x, q.y]))) L.river.push(conv(piece)); });
  each('label', (ft) => { const p = ft.properties; if (!p.knj) return; const g = ft.loadGeometry()[0][0]; const [x, y] = tileToXY(z, tx, ty, g.x, g.y); L.label.push({ name: p.knj, x, y, cat: p.annoCtg }); });
}

// ---------------------------------------------------------------- buildings
function hash(x, y) { let h = Math.imul(Math.round(x * 7) ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(Math.round(y * 13), 0xc2b2ae35); h ^= h >>> 15; return (h >>> 0) / 4294967296; }
const buildings = [];
for (const b of L.bld) {
  let cx = 0, cy = 0; for (const p of b.ring) { cx += p[0]; cy += p[1]; } cx /= b.ring.length; cy /= b.ring.length;
  if (!inB(cx, cy)) continue;
  const a = Math.abs(area2(b.ring)); if (a < 6) continue;
  const r = hash(cx, cy);
  // 高さは推定：地理院の建物の種類（普通建物・堅ろう建物・無壁舎）と面積から
  let h;
  if (b.ft === 3102) h = Math.min(36, 9 + Math.sqrt(a) * 0.45 + r * 8);
  else if (b.ft === 3103) h = 45 + r * 10;
  else if (b.ft === 3111) h = 3.2 + r * 0.8;
  else h = 5.5 + r * 3.5 + (a > 400 ? 2.5 : 0);
  buildings.push({ ring: b.ring, h, kind: b.ft === 3102 || b.ft === 3103 ? 1 : b.ft === 3111 ? 2 : 0, a });
}

// ---------------------------------------------------------------- road widths from 道路縁
const CELL = 12, edgeHash = new Map();
const hk = (x, y) => `${Math.floor(x / CELL)},${Math.floor(y / CELL)}`;
for (const e of L.edge) for (let i = 0; i + 1 < e.length; i++) {
  const a = e[i], b = e[i + 1];
  const x0 = Math.min(a[0], b[0]), x1 = Math.max(a[0], b[0]), y0 = Math.min(a[1], b[1]), y1 = Math.max(a[1], b[1]);
  for (let gx = Math.floor(x0 / CELL); gx <= Math.floor(x1 / CELL); gx++) for (let gy = Math.floor(y0 / CELL); gy <= Math.floor(y1 / CELL); gy++) {
    const k = `${gx},${gy}`; if (!edgeHash.has(k)) edgeHash.set(k, []); edgeHash.get(k).push([a[0], a[1], b[0], b[1]]);
  }
}
function rayHit(mx, my, dx, dy, maxD) {
  let best = Infinity; const seen = new Set();
  for (let s = 0; s <= maxD; s += CELL / 2) {
    const k = hk(mx + dx * s, my + dy * s); if (seen.has(k)) continue; seen.add(k);
    for (const [ax, ay, bx, by] of edgeHash.get(k) || []) {
      const ex = bx - ax, ey = by - ay, den = dx * ey - dy * ex; if (Math.abs(den) < 1e-9) continue;
      const t = ((ax - mx) * ey - (ay - my) * ex) / den, u = ((ax - mx) * dy - (ay - my) * dx) / den;
      if (t > 0.3 && t < best && u >= 0 && u <= 1) best = t;
    }
  }
  return best <= maxD ? best : null;
}
const RANK = { 0: [2.5, 0.8, 4.5], 1: [4.2, 2.4, 7.5], 2: [8.5, 4.5, 16], 3: [15, 10, 25], 4: [22, 15, 50], 5: [4, 1.5, 12], 6: [4, 1.5, 12] };
let measured = 0, fallback = 0;
function widthOf(cl) {
  const [def, lo, hi] = RANK[cl.rank] || RANK[6];
  if (cl.w && cl.w > 1 && cl.w < 60) return { w: cl.w, src: 2 };
  const samples = [];
  for (let i = 0; i + 1 < cl.pts.length; i++) {
    const [ax, ay] = cl.pts[i], [bx, by] = cl.pts[i + 1], len = Math.hypot(bx - ax, by - ay); if (len < 1) continue;
    const nx = -(by - ay) / len, ny = (bx - ax) / len;
    for (let t = 0.25; t < 1; t += 0.5) {
      const mx = ax + (bx - ax) * t, my = ay + (by - ay) * t;
      const l = rayHit(mx, my, nx, ny, 25), r = rayHit(mx, my, -nx, -ny, 25);
      if (l != null && r != null) samples.push(l + r);
    }
  }
  if (samples.length) {
    samples.sort((a, b) => a - b); const med = samples[samples.length >> 1];
    if (med >= lo && med <= hi) { measured++; return { w: med, src: 1 }; }
  }
  fallback++; return { w: def, src: 0 };
}

// ---------------------------------------------------------------- walk graph
const nodes = [], nodeKey = new Map();
const node = (x, y) => { const k = `${Math.round(x * 2)},${Math.round(y * 2)}`; let i = nodeKey.get(k); if (i == null) { i = nodes.length; nodes.push([x, y]); nodeKey.set(k, i); } return i; };
const rawEdges = [];
for (const cl of L.cl) {
  // keep the part inside the bbox (+20 m)
  const pts = cl.pts.filter((p, i, a) => inB(p[0], p[1], 20) || (a[i - 1] && inB(a[i - 1][0], a[i - 1][1], 20)) || (a[i + 1] && inB(a[i + 1][0], a[i + 1][1], 20)));
  if (pts.length < 2) continue;
  const { w, src } = widthOf({ ...cl, pts });
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = node(...pts[i]), b = node(...pts[i + 1]); if (a === b) continue;
    rawEdges.push({ a, b, w, src, rank: cl.rank, ctg: cl.ctg, lv: cl.lv });
  }
}
// merge chains of degree-2 nodes with identical attributes, then split to <= 40 m
const adj = nodes.map(() => []);
rawEdges.forEach((e, i) => { adj[e.a].push(i); adj[e.b].push(i); });
const used = new Uint8Array(rawEdges.length), chains = [];
const same = (e, f) => Math.abs(e.w - f.w) < 0.01 && e.rank === f.rank && e.lv === f.lv && e.ctg === f.ctg;
for (let i = 0; i < rawEdges.length; i++) {
  if (used[i]) continue; used[i] = 1; const e = rawEdges[i];
  let path = [e.a, e.b];
  for (const dir of [1, -1]) {
    while (true) {
      const end = dir > 0 ? path[path.length - 1] : path[0];
      if (adj[end].length !== 2) break;
      const j = adj[end].find((k) => !used[k]); if (j == null || !same(rawEdges[j], e)) break;
      used[j] = 1; const f = rawEdges[j], nxt = f.a === end ? f.b : f.a;
      if (dir > 0) path.push(nxt); else path.unshift(nxt);
      if (nxt === path[dir > 0 ? 0 : path.length - 1]) break;
    }
  }
  chains.push({ path, ...e });
}
const edges = [];
for (const c of chains) {
  const P = c.path.map((i) => nodes[i]); let acc = [c.path[0]], len = 0;
  for (let i = 1; i < P.length; i++) {
    const seg = Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]);
    if (len + seg > 40 && len > 8) {         // split long chains so density stays local
      edges.push({ ...c, path: acc }); acc = [c.path[i - 1]]; len = 0;
    }
    acc.push(c.path[i]); len += seg;
  }
  if (acc.length > 1) edges.push({ ...c, path: acc });
}
// largest connected component
const comp = new Int32Array(nodes.length).fill(-1), eAdj = nodes.map(() => []);
edges.forEach((e, i) => { eAdj[e.path[0]].push(e.path[e.path.length - 1]); eAdj[e.path[e.path.length - 1]].push(e.path[0]); });
let best = -1, bestN = 0;
for (let s = 0; s < nodes.length; s++) {
  if (comp[s] >= 0 || !eAdj[s].length) continue; let n = 0; const st = [s]; comp[s] = s;
  while (st.length) { const v = st.pop(); n++; for (const u of eAdj[v]) if (comp[u] < 0) { comp[u] = s; st.push(u); } }
  if (n > bestN) { bestN = n; best = s; }
}
const keepE = edges.filter((e) => comp[e.path[0]] === best);
// renumber: graph nodes are only chain ends; intermediate points become geometry
const gIdx = new Map(), gNodes = [];
const gnode = (i) => { if (!gIdx.has(i)) { gIdx.set(i, gNodes.length); gNodes.push(nodes[i]); } return gIdx.get(i); };
const gEdges = keepE.map((e) => {
  const P = e.path.map((i) => nodes[i]); let len = 0; for (let i = 1; i < P.length; i++) len += Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]);
  return { a: gnode(e.path[0]), b: gnode(e.path[e.path.length - 1]), len, w: e.w, src: e.src, rank: e.rank, ctg: e.ctg, lv: e.lv, geom: P.slice(1, -1) };
});

// 駅の南北通路（地理院の道路には無いので推定で足す。南口の広場 ↔ 北口）
{
  const near = (x, y) => { let bi = -1, bd = Infinity; gNodes.forEach(([nx, ny], i) => { const d = Math.hypot(nx - x, ny - y); if (d < bd) { bd = d; bi = i; } }); return bi; };
  const a = near(0, -45), b = near(0, 50);
  gEdges.push({ a, b, len: Math.hypot(gNodes[a][0] - gNodes[b][0], gNodes[a][1] - gNodes[b][1]), w: 5, src: 3, rank: 9, ctg: 9, lv: 0, geom: [] });
}

// ---------------------------------------------------------------- terrain (dem5a, 10 m grid)
const dem = { cell: 10, x0: Math.floor(B.x0 / 10) * 10, y0: Math.floor(B.y0 / 10) * 10 };
dem.w = Math.ceil((B.x1 - dem.x0) / 10) + 1; dem.h = Math.ceil((B.y1 - dem.y0) / 10) + 1;
{
  const tiles = new Map();
  for (const f of fs.readdirSync(path.join(RAW, 'dem'))) { const [z, x, y] = f.replace('.png', '').split('_').map(Number); tiles.set(`${x},${y}`, { z, png: PNG.sync.read(fs.readFileSync(path.join(RAW, 'dem', f))) }); }
  const z = 15, n = 2 ** z; const z16 = new Int16Array(dem.w * dem.h);
  for (let j = 0; j < dem.h; j++) for (let i = 0; i < dem.w; i++) {
    const x = dem.x0 + i * 10, y = dem.y0 + j * 10, lon = LON0 + x / MX, lat = LAT0 + y / MY;
    const fx = (lon + 180) / 360 * n, r = lat * Math.PI / 180, fy = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n;
    const t = tiles.get(`${Math.floor(fx)},${Math.floor(fy)}`); let hgt = -9999;
    if (t) { const px = Math.min(255, Math.floor((fx % 1) * 256)), py = Math.min(255, Math.floor((fy % 1) * 256)), o = (py * 256 + px) * 4; const [R, G, Bv] = [t.png.data[o], t.png.data[o + 1], t.png.data[o + 2]];
      if (!(R === 128 && G === 0 && Bv === 0)) { let v = R * 65536 + G * 256 + Bv; if (v >= 2 ** 23) v -= 2 ** 24; hgt = v * 0.01; } }
    z16[j * dem.w + i] = hgt < -9000 ? -32768 : Math.round(hgt * 10);
  }
  dem.z = Array.from(z16);
}

// ---------------------------------------------------------------- meshes (JIS X 0410)
function meshRect(code) {
  const s = String(code); let lat = +s.slice(0, 2) / 1.5, lon = +s.slice(2, 4) + 100, dl = 2 / 3, dn = 1;
  if (s.length >= 6) { lat += +s[4] * dl / 8; lon += +s[5] * dn / 8; dl /= 8; dn /= 8; }
  if (s.length >= 8) { lat += +s[6] * dl / 10; lon += +s[7] * dn / 10; dl /= 10; dn /= 10; }
  for (let k = 8; k < s.length; k++) { const q = +s[k] - 1; dl /= 2; dn /= 2; if (q >= 2) lat += dl; if (q % 2 === 1) lon += dn; }
  return { lat, lon, dl, dn };
}
const meshXY = (code) => { const r = meshRect(code); const [x0, y0] = toXY(r.lon, r.lat), [x1, y1] = toXY(r.lon + r.dn, r.lat + r.dl); return { x0, y0, x1, y1 }; };
// 250 m population (2020 census)
const pop250 = [];
{
  const txt = execSync(`iconv -f SHIFT-JIS -t UTF-8 ${path.join(RAW, 'estat/T001142/tblT001142Q5133.txt')}`, { maxBuffer: 1 << 28 }).toString().split(/\r?\n/);
  const head = txt[1].split(','); const iTot = 4, i65 = head.findIndex((h) => /６５歳以上人口　総数/.test(h));
  for (const line of txt.slice(2)) {
    const c = line.split(','); if (c.length < 10) continue; const r = meshXY(c[0]);
    if (!inB((r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2, 150)) continue;
    const tot = +c[iTot] || 0, o65 = +c[i65] || 0; if (!tot) continue;
    pop250.push({ mesh: c[0], x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1, pop: tot, over65: o65 });
  }
}
// 1 km people flow (MLIT open data, mobile-phone based, monthly)
const flow1km = new Map();
{
  const base = path.join(RAW, 'flow/monthly_mdp_mesh1km_34/34');
  for (const y of fs.readdirSync(base)) for (const m of fs.readdirSync(path.join(base, y))) {
    const csv = execSync(`unzip -p ${path.join(base, y, m)}/*.zip`, { maxBuffer: 1 << 28 }).toString().split('\n');
    for (const line of csv) {
      if (!line.startsWith('5133')) continue; const [mesh, , , yy, mm, dayflag, tz, pop] = line.split(',');
      const r = meshXY(mesh); if (!inB((r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2, 600)) continue;
      if (!flow1km.has(mesh)) flow1km.set(mesh, { mesh, ...r, v: {} });
      flow1km.get(mesh).v[`${yy}${mm}_${dayflag}_${tz}`] = +pop;   // dayflag 0休日 1平日 2全日 / tz 0昼 1深夜 2終日
    }
  }
}

// ---------------------------------------------------------------- 三原市 通行量調査（16地点）
// 位置は計画書 p.21 の「通行量調査地点」の図から読み取り（画像の画素 → 地理院の注記4点で相似変換）。
const COUNT_PTS = [
  [1, '三原国際ホテル前', 466, 868, [2115, 2060, 1421, 1465, 1551, 1422, 1647], [1298, 1393, 1232, 1766, 1576, 1338, 1513]],
  [2, 'ペアシティ三原西館南側', 423, 897, [1197, 1561, 1662, 1479, 1316, 802, 1239], [649, 698, 895, 1353, 1341, 1204, 1307]],
  [3, 'マリンロード', 508, 873, [1209, 1567, 743, 981, 1274, 1390, 1154], [930, 999, 1111, 1161, 1233, 1378, 1516]],
  [4, 'グーテビル前', 538, 892, [1564, 1590, 1455, 1403, 1381, 1443, 1234], [1050, 1141, 1124, 1303, 1729, 1278, 1169]],
  [5, '三原城町病院駐車場前（国道185号を横断）', 568, 930, [794, 1015, 1186, 1296, 1167, 1357, 1178], [753, 845, 1028, 1060, 1316, 1411, 1204]],
  [6, '三原小学校前バス停', 478, 775, [790, 847, 915, 1165, 712, 1088, 989], [317, 461, 506, 689, 630, 683, 460]],
  [7, 'サロンいろは前', 342, 786, [597, 491, 613, 627, 674, 637, 522], [287, 302, 314, 479, 263, 373, 363]],
  [8, 'サンライズ港町前（帝人通り）', 393, 869, [2009, 884, 486, 650, 824, 1135, 1069], [722, 664, 609, 556, 534, 822, 643]],
  [9, '旧広銀前（帝人通り）', 378, 904, [1716, 1614, 1829, 1580, 1822, 1844, 1473], [658, 809, 1075, 1084, 1245, 1315, 1136]],
  [10, '市営円一町駐車場前（並木通り）', 345, 997, [2799, 2560, 2371, 1880, 1777, 2340, 2077], [1686, 1686, 1978, 1627, 1462, 1913, 1444]],
  [11, 'レストランかねしょう前', 381, 937, [1715, 1899, 1947, 1872, 1608, 1944, 1788], [1104, 1309, 1272, 1625, 1840, 1808, 1778]],
  [12, '勝村建材店前', 297, 866, [1330, 881, 944, 953, 1516, 1387, 1266], [678, 757, 621, 919, 1103, 876, 702]],
  [13, '西1番ガード', 406, 817, [1201, 878, 742, 1245, 1216, 1411, 996], [531, 743, 606, 822, 790, 808, 806]],
  [14, '東2番ガード', 576, 809, [1951, 1725, 1927, 2244, 2135, 2102, 2017], [1005, 1084, 1407, 1092, 1329, 1193, 1172]],
  [15, '三原城町病院駐車場前（国道185号に並行）', 580, 946, [1357, 1678, 1566, 1779, 1831, 1784, 1591], [1268, 1383, 1410, 1807, 2085, 1825, 1727]],
  [16, 'フジグラン三原前', 316, 1120, [2029, 1624, 1849, 1580, 1376, 1524, 1335], [1239, 1371, 1440, 1154, 1383, 1159, 931]],
];
const CTRL = [   // 図の画素 → 地理院の注記
  [477, 833, '三原駅'], [352, 948, '三原市役所'], [325, 990, '三原リージョンプラザ'], [468, 799, '小早川氏城跡三原城跡'],
];
function similarity(src, dst) {           // least squares x' = a x - b y + c, y' = b x + a y + d
  let n = src.length, sx = 0, sy = 0, tx = 0, ty = 0; src.forEach((p, i) => { sx += p[0]; sy += p[1]; tx += dst[i][0]; ty += dst[i][1]; });
  sx /= n; sy /= n; tx /= n; ty /= n; let num1 = 0, num2 = 0, den = 0;
  src.forEach((p, i) => { const u = p[0] - sx, v = p[1] - sy, X = dst[i][0] - tx, Y = dst[i][1] - ty; num1 += u * X + v * Y; num2 += u * Y - v * X; den += u * u + v * v; });
  const a = num1 / den, b = num2 / den; return (p) => [a * (p[0] - sx) - b * (p[1] - sy) + tx, b * (p[0] - sx) + a * (p[1] - sy) + ty];
}
const labelAt = (name) => L.label.find((l) => l.name === name);
const tf = similarity(CTRL.map((c) => [c[0], -c[1]]), CTRL.map((c) => { const l = labelAt(c[2]); if (!l) throw new Error('label ' + c[2]); return [l.x, l.y]; }));
const ctrlErr = CTRL.map((c) => { const p = tf([c[0], -c[1]]), l = labelAt(c[2]); return Math.hypot(p[0] - l.x, p[1] - l.y); });
function nearestEdge(x, y) {
  let best = null, bd = Infinity;
  gEdges.forEach((e, i) => {
    const P = [gNodes[e.a], ...e.geom, gNodes[e.b]];
    for (let k = 0; k + 1 < P.length; k++) {
      const [ax, ay] = P[k], [bx, by] = P[k + 1], dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy || 1;
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L2)), d = Math.hypot(ax + dx * t - x, ay + dy * t - y);
      const score = d + (e.w < 4 ? 30 : 0);   // 調査は通りで行う：近くに幅4m以上の道があればそちら
      if (score < bd) { bd = score; best = { edge: i, x: ax + dx * t, y: ay + dy * t, d }; }
    }
  });
  return best;
}
const counts = COUNT_PTS.map(([id, name, px, py, wd, hd]) => {
  const [x, y] = tf([px, -py]); const s = nearestEdge(x, y);
  return { id, name, x: s.x, y: s.y, edge: s.edge, snap: s.d, weekday: wd, holiday: hd };
});

// ---------------------------------------------------------------- labels to show
const LABEL_KEEP = new Set([422, 881, 885, 886, 673, 532, 413, 681, 800, 883, 887]);
const labels = []; const seenL = new Set();
for (const l of L.label) {
  if (!inB(l.x, l.y) || seenL.has(l.name) || !LABEL_KEEP.has(l.cat)) continue; seenL.add(l.name);
  labels.push([l.name, dm(l.x), dm(l.y), l.cat]);
}

// ---------------------------------------------------------------- write
const flat = (pts) => pts.flatMap(([x, y]) => [dm(x), dm(y)]);
const clipToB = (pts) => pts.filter(([x, y]) => inB(x, y, 60));
const out = {
  meta: {
    ...CFG, built: new Date().toISOString().slice(0, 10), units: 'decimetres, x=east y=north from origin',
    bounds: [dm(B.x0), dm(B.y0), dm(B.x1), dm(B.y1)],
    stats: { buildings: buildings.length, nodes: gNodes.length, edges: gEdges.length, widthMeasured: measured, widthFromClass: fallback, countCtrlErrM: ctrlErr.map((v) => +v.toFixed(1)), countSnapM: counts.map((c) => +c.snap.toFixed(1)) },
    sources: [
      { name: '国土地理院 ベクトルタイル（建物・道路中心線・道路縁・鉄道・水域・注記）', url: 'https://maps.gsi.go.jp/development/ichiran.html', license: '国土地理院コンテンツ利用規約（出典の明示）' },
      { name: '国土地理院 標高タイル（基盤地図情報 数値標高モデル 5m）', url: 'https://maps.gsi.go.jp/development/ichiran.html', license: '国土地理院コンテンツ利用規約' },
      { name: '総務省統計局 2020年国勢調査 250mメッシュ人口（e-Stat）', url: 'https://www.e-stat.go.jp/gis', license: '政府標準利用規約' },
      { name: '国土交通省 全国の人流オープンデータ（1kmメッシュ）', url: 'https://www.geospatial.jp/ckan/dataset/mlit-1km-fromto', license: 'CC BY 4.0' },
      { name: '三原市 第2期中心市街地活性化基本計画（歩行者・自転車通行量調査 16地点）', url: 'https://www.city.mihara.hiroshima.jp/uploaded/attachment/153292.pdf', license: '三原市公表資料' },
    ],
  },
  buildings: { h: buildings.map((b) => dm(b.h)), k: buildings.map((b) => b.kind), r: buildings.map((b) => flat(b.ring)) },
  graph: {
    nodes: gNodes.flatMap(([x, y]) => [dm(x), dm(y)]),
    edges: gEdges.map((e) => [e.a, e.b, dm(e.len), dm(e.w), e.src, e.rank, e.ctg ?? 9, e.lv, flat(e.geom)]),
  },
  rail: L.rail.map((r) => flat(clipToB(r.pts))).filter((r) => r.length >= 4),
  water: L.water.filter((r) => r.some(([x, y]) => inB(x, y, 100))).map(flat),
  coast: L.coast.map((r) => flat(clipToB(r))).filter((r) => r.length >= 4),
  river: L.river.map((r) => flat(clipToB(r))).filter((r) => r.length >= 4),
  labels,
  dem: { ...dem, x0: dm(dem.x0), y0: dm(dem.y0) },
  pop250: pop250.map((p) => [p.mesh, dm(p.x0), dm(p.y0), dm(p.x1), dm(p.y1), p.pop, p.over65]),
  flow1km: [...flow1km.values()].map((f) => [f.mesh, dm(f.x0), dm(f.y0), dm(f.x1), dm(f.y1), f.v]),
  counts: counts.map((c) => ({ ...c, x: dm(c.x), y: dm(c.y), snap: +c.snap.toFixed(1) })),
};
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'city.json'), JSON.stringify(out));
console.log(JSON.stringify(out.meta.stats));
console.log('size', (fs.statSync(path.join(OUT, 'city.json')).size / 1e6).toFixed(2), 'MB', 'pop250', pop250.length, 'flow1km', flow1km.size, 'labels', labels.length, 'water', out.water.length);
