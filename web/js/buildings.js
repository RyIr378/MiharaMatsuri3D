import { PHOTO_GLSL, addPhotoUniforms } from './photo.js';
// Buildings of the real town (国土地理院の建物の形) as a stylised city model, in one draw call:
//  - small wooden houses (普通建物): walls up to the eaves, gable or hip roofs of kawara tiles or metal with
//    eaves overhang, fascia and ridge tiles; the roof is fitted to the oriented bounding box and clipped to
//    the footprint, so L-shaped houses get a continuous roof too; an entrance door (with a small canopy) on
//    the wall facing the street and a first-floor balcony on most two-storey houses;
//  - concrete buildings (堅ろう建物) and large stores/factories: flat roofs behind a parapet, penthouses and
//    rooftop units, balconies on apartment blocks;
//  - sheds/carports without walls (普通無壁舎): a thin roof on posts;
//  - shop fronts (glass, sign band, shutters, awnings, vertical signs) on walls that face a street near the
//    wide roads, and procedural windows in the shader (lit warm at night, deterministic per window).
// Heights are the estimated building heights from the data; colours come from a hash of the footprint.
// Repeated footprints in the data (overlapping tiles) are drawn once.
// makeBuildings(THREE, city, hAt, opts) -> THREE.Group (userData.stats: counts, triangles, build ms);
// setBuildingsNight(group, night 0..1) updates lighting.
// opts.wideRoad(x, y) -> true when a street 8 m or wider passes within ~25 m (shop fronts).

// wall/roof styles understood by the shader (attribute aBp.x)
const ROOF = 0, HOUSE = 1, OFFICE = 2, APT = 3, LOW = 4, PLAIN = 5, SIGN = 6, BALC = 8;
// roof finishes (aBp.z when style is ROOF)
const R_FLAT = 0, R_TILE = 1, R_METAL = 2, R_SHED = 3;

function palette(list) {
  const cols = [], cum = []; let s = 0;
  for (const [hex, w] of list) { s += w; cum.push(s); const v = parseInt(hex.slice(1), 16); cols.push([(v >> 16) & 255, (v >> 8) & 255, v & 255]); }
  for (let i = 0; i < cum.length; i++) cum[i] /= s;
  return { cols, cum };
}
const pick = (p, r) => { for (let i = 0; i < p.cum.length; i++) if (r <= p.cum[i]) return p.cols[i]; return p.cols[p.cols.length - 1]; };
const shade = (c, f) => [Math.min(255, c[0] * f), Math.min(255, c[1] * f), Math.min(255, c[2] * f)];

// colours seen in Street View around Mihara station (sRGB)
const HOUSE_WALL = palette([['#ece8df', 20], ['#e4ddce', 14], ['#d9cfbb', 12], ['#cfcdc6', 12], ['#c3b9aa', 8], ['#b8bec2', 6], ['#aa9a88', 6], ['#8c7664', 6], ['#6f5b4b', 4], ['#e9e3d2', 8], ['#a2a6a6', 3]]);
const TILE_ROOF = palette([['#4f5661', 30], ['#454b54', 12], ['#8d939b', 16], ['#6e747c', 10], ['#5a4a3f', 10], ['#3c3f44', 8], ['#7b4a3a', 4]]);
const METAL_ROOF = palette([['#5c7896', 26], ['#4d6680', 14], ['#667c6c', 12], ['#7a5246', 12], ['#8f9497', 20], ['#3f4a55', 16]]);
const CONC_WALL = palette([['#ebe9e3', 18], ['#dedbd2', 14], ['#d6cbb7', 12], ['#c9c7c0', 12], ['#b7b3aa', 8], ['#a68b73', 7], ['#c4a98f', 6], ['#d9d2c9', 8], ['#bfc6cb', 5], ['#e2d6c6', 6]]);
const LOW_WALL = palette([['#dcdbd5', 20], ['#c9cdd1', 16], ['#e6e3da', 14], ['#b9c2c7', 10], ['#a7b0b5', 6], ['#d5cbb8', 8]]);
const FLAT_ROOF = palette([['#a8a8a3', 30], ['#b5b4ae', 26], ['#9c9d99', 18], ['#8c918d', 10], ['#7f9384', 5], ['#c4c2ba', 11]]);
const SHED_ROOF = palette([['#8f9497', 24], ['#5c7896', 16], ['#667c6c', 12], ['#7a5a4a', 12], ['#c9d0d0', 18], ['#a6a9a8', 18]]);
const AWNING = palette([['#b8433a', 4], ['#3f7a5a', 3], ['#3d5f8f', 3], ['#d07a32', 2], ['#e8e4da', 3], ['#7a5a3a', 3], ['#5d6266', 3]]);
const SIGN_COL = palette([['#f2f0ea', 5], ['#c8382f', 3], ['#2f5fa8', 3], ['#e8a823', 2], ['#2c8a5a', 2], ['#1f2a36', 2]]);

function rng(seed) {   // mulberry32
  let s = seed >>> 0;
  return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// spatial index of the street centrelines: nearRoad(x, y, gap) -> width of the nearest street whose edge is within gap metres
function roadIndex(graph) {
  const nodes = graph.nodes, CELL = 20;
  const ax = [], ay = [], bx = [], by = [], sw = [];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const e of graph.edges) {
    const a = e[0], b = e[1], w = e[3] / 10, gm = e[8] || [];
    const pts = [nodes[2 * a] / 10, nodes[2 * a + 1] / 10]; for (let i = 0; i < gm.length; i++) pts.push(gm[i] / 10); pts.push(nodes[2 * b] / 10, nodes[2 * b + 1] / 10);
    for (let i = 0; i + 3 < pts.length; i += 2) {
      ax.push(pts[i]); ay.push(pts[i + 1]); bx.push(pts[i + 2]); by.push(pts[i + 3]); sw.push(w);
      x0 = Math.min(x0, pts[i], pts[i + 2]); x1 = Math.max(x1, pts[i], pts[i + 2]); y0 = Math.min(y0, pts[i + 1], pts[i + 3]); y1 = Math.max(y1, pts[i + 1], pts[i + 3]);
    }
  }
  if (!ax.length) return () => 0;
  x0 -= 40; y0 -= 40; const nx = Math.ceil((x1 + 40 - x0) / CELL), ny = Math.ceil((y1 + 40 - y0) / CELL), grid = new Map();
  for (let s = 0; s < ax.length; s++) {
    const pad = sw[s] / 2 + 6;
    const i0 = Math.max(0, Math.floor((Math.min(ax[s], bx[s]) - pad - x0) / CELL)), i1 = Math.min(nx - 1, Math.floor((Math.max(ax[s], bx[s]) + pad - x0) / CELL));
    const j0 = Math.max(0, Math.floor((Math.min(ay[s], by[s]) - pad - y0) / CELL)), j1 = Math.min(ny - 1, Math.floor((Math.max(ay[s], by[s]) + pad - y0) / CELL));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) { const k = j * nx + i; let l = grid.get(k); if (!l) grid.set(k, l = []); l.push(s); }
  }
  return (x, y, gap) => {
    const i = Math.floor((x - x0) / CELL), j = Math.floor((y - y0) / CELL); if (i < 0 || j < 0 || i >= nx || j >= ny) return 0;
    const l = grid.get(j * nx + i); if (!l) return 0;
    let best = gap, w = 0;
    for (const s of l) {
      const dx = bx[s] - ax[s], dy = by[s] - ay[s], L2 = dx * dx + dy * dy || 1;
      const t = Math.max(0, Math.min(1, ((x - ax[s]) * dx + (y - ay[s]) * dy) / L2));
      const d = Math.hypot(x - ax[s] - t * dx, y - ay[s] - t * dy) - sw[s] / 2;
      if (d < best) { best = d; w = sw[s]; }
    }
    return w;
  };
}

// The footprints repeat (overlapping tiles: the same polygon twice, or a building plus the pieces it was cut into
// at a tile edge). Returns the indices to draw, largest first, without repeats and without pieces whose centroid
// lies inside a footprint already taken and is not taller (coplanar walls would z-fight).
function uniqueFootprints(rings, heights) {
  const N = rings.length, area = new Float64Array(N), cxs = new Float64Array(N), cys = new Float64Array(N), box = new Float64Array(N * 4), idx = [];
  for (let b = 0; b < N; b++) {
    const r = rings[b], n = r.length >> 1; if (n < 3) continue;
    let A = 0, cx = 0, cy = 0, x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < n; i++) {
      const j = i + 1 === n ? 0 : i + 1, xi = r[2 * i] - r[0], yi = r[2 * i + 1] - r[1], xj = r[2 * j] - r[0], yj = r[2 * j + 1] - r[1], c = xi * yj - xj * yi;
      A += c; cx += (xi + xj) * c; cy += (yi + yj) * c;
      x0 = Math.min(x0, r[2 * i]); x1 = Math.max(x1, r[2 * i]); y0 = Math.min(y0, r[2 * i + 1]); y1 = Math.max(y1, r[2 * i + 1]);
    }
    if (Math.abs(A) < 1) continue;
    area[b] = Math.abs(A) / 2; cxs[b] = cx / (3 * A) + r[0]; cys[b] = cy / (3 * A) + r[1];
    box[4 * b] = x0; box[4 * b + 1] = y0; box[4 * b + 2] = x1; box[4 * b + 3] = y1; idx.push(b);
  }
  idx.sort((a, b) => area[b] - area[a]);
  const CELL = 300, grid = new Map(), seen = new Set(), out = [];   // decimetres
  const inside = (r, x, y) => { let c = false; const n = r.length >> 1; for (let i = 0, j = n - 1; i < n; j = i++) { const yi = r[2 * i + 1], yj = r[2 * j + 1]; if ((yi > y) !== (yj > y) && x < (r[2 * j] - r[2 * i]) * (y - yi) / (yj - yi) + r[2 * i]) c = !c; } return c; };
  for (const b of idx) {
    const x = cxs[b], y = cys[b], key = Math.round(x / 2.5) * 1e7 + Math.round(y / 2.5) * 10 + (Math.round(area[b] / 100) % 10);
    if (seen.has(key)) continue;
    const l = grid.get(Math.floor(x / CELL) * 65536 + Math.floor(y / CELL)); let skip = false;
    if (l) for (const v of l) if (heights[b] <= heights[v] + 10 && x > box[4 * v] && x < box[4 * v + 2] && y > box[4 * v + 1] && y < box[4 * v + 3] && inside(rings[v], x, y)) { skip = true; break; }
    if (skip) continue;
    seen.add(key); out.push(b);
    for (let i = Math.floor(box[4 * b] / CELL); i <= Math.floor(box[4 * b + 2] / CELL); i++) for (let j = Math.floor(box[4 * b + 1] / CELL); j <= Math.floor(box[4 * b + 3] / CELL); j++) {
      const k = i * 65536 + j; let g = grid.get(k); if (!g) grid.set(k, g = []); g.push(b);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------- shader
const VERT_PARS = /* glsl */`
attribute vec3 aBw; attribute vec4 aBp; attribute vec3 aBc;
varying vec3 vBw; flat varying vec4 vBp; flat varying vec3 vBc; varying vec2 vPW;`;
const FRAG_PARS = /* glsl */`
uniform float uNight; varying vec2 vPW;
${PHOTO_GLSL}
varying vec3 vBw; flat varying vec4 vBp; flat varying vec3 vBc;   // flat: per-face constants must not wobble (hashes)
float bHash(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
vec3 bLin(vec3 c) { return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }
// box-filtered pulse: 1 inside [a, b], with edges smoothed over w (the pixel footprint)
float bPulse(float x, float a, float b, float w) { w = max(w, 1e-4); return clamp((x - a) / w + 0.5, 0.0, 1.0) * clamp((b - x) / w + 0.5, 0.0, 1.0); }
// fades a periodic pattern out before it aliases (d = pixel footprint in the pattern's units)
float bFade(float d, float period) { return 1.0 - smoothstep(0.18, 0.45, d / period); }
vec3 bSignCol(float sd) {   // shop signs and store bands
  float h = fract(sd * 7.31);
  vec3 c = h < 0.22 ? vec3(0.72, 0.26, 0.23) : h < 0.36 ? vec3(0.24, 0.37, 0.56) : h < 0.46 ? vec3(0.25, 0.48, 0.35) : h < 0.54 ? vec3(0.82, 0.55, 0.2) : h < 0.66 ? vec3(0.2, 0.22, 0.24) : vec3(0.91, 0.89, 0.85);
  return bLin(c);
}
`;
// Wall space: vBw = (u in window bays, height above the ground in m, height of the window zone top in m);
// vBp = (style, seed 0..255, shop-front height in dm (walls) or roof finish (roofs), bay width in 1/20 m).
const FRAG_MAIN = /* glsl */`
vec3 bEmit = vec3(0.0);
{
  float st = floor(vBp.x + 0.5), sd = floor(vBp.y + 0.5) / 255.0;
  vec3 alb = bLin(vBc);
  if (st < 0.5) {
    // ---------------- roofs (u along the eaves, v up the slope, metres)
    float rt = floor(vBp.z + 0.5);
    vec2 dd = fwidth(vBw.xy);
    if (!gl_FrontFacing) alb = vec3(0.36, 0.34, 0.31);                   // soffit under the eaves
    else if (rt == 1.0) {                                                 // kawara: tile columns + overlapping rows
      float col = 0.5 + 0.5 * cos(6.2832 * vBw.x / 0.30);
      float row = 1.0 - smoothstep(0.0, 0.07 + dd.y, fract(vBw.y / 0.26));
      alb *= 1.0 + 0.20 * (col - 0.5) * bFade(dd.x, 0.30) - 0.20 * row * bFade(dd.y, 0.26);
    } else if (rt == 2.0) {                                               // standing-seam metal
      float f = fract(vBw.x / 0.45), d = min(f, 1.0 - f) * 0.45;
      alb *= 1.0 + 0.22 * (1.0 - smoothstep(0.012, 0.012 + dd.x, d)) * bFade(dd.x, 0.45);
    } else if (rt == 3.0) {                                               // corrugated sheet
      alb *= 1.0 + 0.12 * cos(6.2832 * vBw.x / 0.18) * bFade(dd.x, 0.18);
    } else {                                                              // concrete roof: expansion joints
      vec2 f = fract(vBw.xy / 3.0), d = min(f, 1.0 - f) * 3.0;
      float j = 1.0 - smoothstep(0.03, 0.03 + max(dd.x, dd.y), min(d.x, d.y));
      alb *= 1.0 - 0.07 * j * bFade(max(dd.x, dd.y), 3.0);
    }
    if (gl_FrontFacing && uPhotoOn > 0.5) alb = mix(alb, photoAt(vPW), 0.8);   // the real roof colour from the aerial photo
  } else if (st == 5.0) {
    // plain surfaces (parapet caps, penthouses, posts, balconies, fascia)
  } else if (st == 6.0) {
    bEmit = alb * 0.75 * uNight;                                          // signs glow at night
  } else {
    // ---------------- walls with windows
    float bw = max(vBp.w / 20.0, 0.3), ux = vBw.x, vy = vBw.y, topH = vBw.z;
    // aBp.z: shop-front height (dm), or 100 + door bay, or 250 = store band
    float shopH = vBp.z < 99.5 ? vBp.z / 10.0 : 0.0, door = vBp.z > 99.5 && vBp.z < 249.5 ? vBp.z - 100.0 : -1.0;
    float fh = 2.9, g0 = 0.45, x0 = 0.15, x1 = 0.85, y0 = 0.33, y1 = 0.80, prob = 0.62, litP = 0.32;
    vec3 glassC = vec3(0.030, 0.036, 0.045), frameC = vec3(0.42, 0.43, 0.43), litC = vec3(1.0, 0.63, 0.26);
    if (st == 2.0) { fh = 3.5; g0 = 0.2; x0 = 0.04; x1 = 0.96; y0 = 0.30; y1 = 0.84; prob = 1.0; litP = 0.30; glassC = vec3(0.045, 0.062, 0.08); frameC = vec3(0.3, 0.31, 0.32); if (sd > 0.55) litC = vec3(0.86, 0.9, 0.86); }
    else if (st == 3.0) { fh = 3.0; g0 = 0.3; x0 = 0.24; x1 = 0.76; y0 = 0.34; y1 = 0.78; prob = 0.85; litP = 0.38; }
    else if (st == 8.0) { fh = 3.0; g0 = 0.3; x0 = 0.12; x1 = 0.88; y0 = 0.05; y1 = 0.80; prob = 0.95; litP = 0.40; }
    else if (st == 4.0) { fh = 4.6; g0 = 0.2; x0 = 0.08; x1 = 0.92; y0 = 0.56; y1 = 0.80; prob = 0.4; litP = 0.30; litC = vec3(0.9, 0.9, 0.82); }
    float dux = fwidth(ux), dvy = fwidth(vy), pix = max(dux * bw, dvy);
    float ao = mix(0.6, 1.0, smoothstep(-0.2, 1.7, vy));
    if (st == 1.0) ao *= 1.0 - 0.14 * smoothstep(topH - 0.8, topH, vy) * (1.0 - smoothstep(topH + 0.05, topH + 0.4, vy));
    if (st == 4.0 && sd > 0.45) {                                         // metal siding ribs on sheds/factories
      float f = fract(ux * bw / 0.35); alb *= 1.0 - 0.08 * (1.0 - smoothstep(0.0, 0.18 + dux * bw / 0.35, min(f, 1.0 - f) * 2.0)) * bFade(dux * bw, 0.35);
    }
    if (shopH > 0.0 && vy < shopH) {
      // ---------------- shop front: plinth, glass (or a closed shutter), sign band
      float signB = shopH - 0.75, fx = fract(ux);
      vec3 sc = bSignCol(sd);
      float inSign = smoothstep(signB - dvy, signB + dvy, vy);
      float shut = step(0.74, fract(sd * 3.97));
      float mull = 1.0 - bPulse(fx, 0.03, 0.97, dux);
      vec3 front;
      if (shut > 0.5) {
        float rib = 0.5 + 0.5 * cos(6.2832 * vy / 0.12);
        front = vec3(0.40, 0.41, 0.41) * (0.9 + 0.12 * rib * bFade(dvy, 0.12));
      } else {
        vec3 inside = mix(vec3(0.028, 0.03, 0.032), vec3(0.11, 0.095, 0.075), bHash(vec2(floor(ux), sd * 13.0)));
        front = mix(inside, vec3(0.28, 0.29, 0.29), mull);
        bEmit += vec3(1.0, 0.80, 0.55) * (1.0 - mull) * (1.0 - inSign) * step(fract(sd * 5.3), 0.85) * uNight * 1.1;
      }
      front = mix(vec3(0.07), front, smoothstep(0.22 - dvy, 0.22 + dvy, vy));
      float letter = step(0.4, bHash(vec2(floor(ux), sd * 7.0))) * bPulse(fx, 0.1, 0.9, dux) * bPulse(vy, signB + 0.22, shopH - 0.2, dvy) * bFade(dux * bw, 1.2);
      vec3 ink = dot(sc, vec3(0.3, 0.6, 0.1)) > 0.35 ? sc * 0.18 : vec3(0.75, 0.74, 0.7);
      vec3 sign = mix(sc, ink, letter * 0.75);
      alb = mix(front, sign, inSign);
      bEmit += sc * inSign * uNight * 0.45;
    } else {
      // ---------------- windows on each floor
      float fs = shopH > 0.0 ? shopH : g0;
      float fyM = (vy - fs) / fh, iy = floor(fyM), fy = fract(fyM), ix = floor(ux), fx = fract(ux);
      vec2 cell = vec2(ix, iy) + sd * vec2(37.13, 91.71);
      float h1 = bHash(cell), h2 = bHash(cell + 17.17), h3 = bHash(cell + 41.3);
      float fits = step(fs + (iy + y1) * fh, topH - 0.15) * step(0.0, iy);
      float wx0 = x0, wx1 = x1, wy0 = y0, wy1 = y1;
      if (st == 1.0 && iy < 0.5 && h2 > 0.55) wy0 = 0.06;                 // sliding doors to the garden
      float present = step(h1, prob) * fits;
      bool isDoor = iy == 0.0 && ix == door;                               // entrance door of a house
      if (isDoor) { wx0 = 0.25; wx1 = 0.75; wy0 = (0.2 - g0) / fh; wy1 = (2.3 - g0) / fh; present = 1.0; }
      float ex = dux, ey = dvy / fh, fwx = 0.06 / bw, fwy = 0.06 / fh;
      float wmask = bPulse(fx, wx0, wx1, ex) * bPulse(fy, wy0, wy1, ey);
      float gmask = bPulse(fx, wx0 + fwx, wx1 - fwx, ex) * bPulse(fy, wy0 + fwy, wy1 - fwy, ey);
      float winSize = min((x1 - x0) * bw, (y1 - y0) * fh);
      float far = smoothstep(0.14, 0.42, pix / winSize);
      float cov = (x1 - x0) * (y1 - y0) * prob * fits * 0.92;
      vec3 gc = glassC * (0.75 + 0.6 * h2);
      if (st != 2.0 && h2 > 0.7) gc = vec3(0.20, 0.185, 0.16);           // curtains
      gc += vec3(0.04, 0.05, 0.065) * smoothstep(wy0, wy1, fy);          // sky reflection towards the top
      if (isDoor) gc = fract(sd * 11.3) < 0.6 ? vec3(0.075, 0.05, 0.035) : vec3(0.33, 0.30, 0.26);
      gc = mix(gc, glassC * 1.25, far);
      alb = mix(alb, frameC, (wmask - gmask) * present * (1.0 - far));
      alb = mix(alb, gc, mix(gmask * present, cov, far));
      if (st == 2.0 || st == 3.0 || st == 8.0) {                          // slab edge at each floor
        float d = fract(fyM); d = min(d, 1.0 - d) * fh;
        alb *= 1.0 - 0.10 * (1.0 - smoothstep(0.08, 0.08 + dvy, d)) * bFade(dvy, fh) * step(fs + fh * 0.5, vy) * step(vy, topH);
      }
      float lit = step(h3, litP);
      if (isDoor) lit = 0.45;                                             // porch light
      bEmit += litC * uNight * mix(gmask * present * lit * (0.65 + 0.6 * h2), cov * litP * 0.9, far);
    }
    if (vBp.z > 249.5) {                                                  // coloured band along the top of a store
      float b = bPulse(vy, topH - 1.6, topH - 0.5, dvy); vec3 bc = bSignCol(sd);
      alb = mix(alb, bc, b); bEmit += bc * b * uNight * 0.35;
    }
    alb *= ao;
  }
  diffuseColor.rgb = alb * (1.0 - 0.28 * uNight);
}
`;

function buildingMaterial(THREE) {
  const uNight = { value: 0 };
  const m = new THREE.MeshLambertMaterial({ side: THREE.DoubleSide });
  m.userData.uNight = uNight;
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uNight = uNight; addPhotoUniforms(sh);
    sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\n' + VERT_PARS)
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n\tvBw = aBw; vBp = aBp; vBc = aBc; vPW = (modelMatrix * vec4(transformed, 1.0)).xz * vec2(1.0, -1.0);');
    sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\n' + FRAG_PARS)
      .replace('#include <color_fragment>', FRAG_MAIN)
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n\ttotalEmissiveRadiance += bEmit;');
  };
  m.customProgramCacheKey = () => 'mihara-buildings-2';
  return m;
}

// ---------------------------------------------------------------------------------------------- geometry
export function makeBuildings(THREE, city, hAt, opts = {}) {
  const T0 = performance.now();
  const BLD = city.buildings, wideRoad = opts.wideRoad || (() => false);
  const nearRoad = city.graph ? roadIndex(city.graph) : () => 0;

  const order = uniqueFootprints(BLD.r, BLD.h);
  // vertex buffers, sized for ~110 vertices / ~55 triangles per building and grown on demand
  let vcap = Math.max(1 << 14, order.length * 112), icap = Math.max(1 << 15, order.length * 170), nv = 0, ni = 0;
  let P = new Float32Array(vcap * 3), NR = new Int8Array(vcap * 3), WB = new Float32Array(vcap * 3), Q = new Uint8Array(vcap * 4), CC = new Uint8Array(vcap * 3), IX = new Uint32Array(icap);
  const re = (a, n) => { const b = new a.constructor(n); b.set(a); return b; };
  const grow = (v, i) => {
    if (nv + v > vcap) { while (nv + v > vcap) vcap *= 2; P = re(P, vcap * 3); NR = re(NR, vcap * 3); WB = re(WB, vcap * 3); Q = re(Q, vcap * 4); CC = re(CC, vcap * 3); }
    if (ni + i > icap) { while (ni + i > icap) icap *= 2; IX = re(IX, icap); }
  };
  // current vertex state: normal (plan coords east, north, up), style params, colour
  let nx = 0, ny = 0, nz = 1, q0 = 0, q1 = 0, q2 = 0, q3 = 0, c0 = 0, c1 = 0, c2 = 0;
  const state = (style, seed, p2, p3, col) => { q0 = style; q1 = seed & 255; q2 = Math.max(0, Math.min(255, Math.round(p2))); q3 = Math.max(0, Math.min(255, Math.round(p3))); c0 = col[0]; c1 = col[1]; c2 = col[2]; };
  const normal = (ex, ey, ez) => { const l = Math.hypot(ex, ey, ez) || 1; nx = ex / l; ny = ey / l; nz = ez / l; };
  const V = (x, y, h, u, v, w) => {
    const k = nv * 3, j = nv * 4;
    P[k] = x; P[k + 1] = h; P[k + 2] = -y;
    NR[k] = Math.round(nx * 127); NR[k + 1] = Math.round(nz * 127); NR[k + 2] = Math.round(-ny * 127);
    WB[k] = u; WB[k + 1] = v; WB[k + 2] = w;
    Q[j] = q0; Q[j + 1] = q1; Q[j + 2] = q2; Q[j + 3] = q3;
    CC[k] = c0; CC[k + 1] = c1; CC[k + 2] = c2;
    return nv++;
  };
  // triangle, wound so that its front faces the vertex normal
  const tri = (a, b, c) => {
    const ka = a * 3, kb = b * 3, kc = c * 3;
    const ux = P[kb] - P[ka], uy = P[kb + 1] - P[ka + 1], uz = P[kb + 2] - P[ka + 2], vx = P[kc] - P[ka], vy = P[kc + 1] - P[ka + 1], vz = P[kc + 2] - P[ka + 2];
    const d = (uy * vz - uz * vy) * NR[ka] + (uz * vx - ux * vz) * NR[ka + 1] + (ux * vy - uy * vx) * NR[ka + 2];
    if (d >= 0) { IX[ni++] = a; IX[ni++] = b; IX[ni++] = c; } else { IX[ni++] = a; IX[ni++] = c; IX[ni++] = b; }
  };
  const quad = (a, b, c, d) => { tri(a, b, c); tri(a, c, d); };

  // ---- planar polygons: height h0 + ga*x + gb*y, wall-space u = ua*x + ub*y, v = va*x + vb*y + vc
  const V2 = [];
  function triangulate(X, Y, n) {
    let sign = 0, convex = true;
    for (let i = 0; i < n && convex; i++) {
      const a = i, b = (i + 1) % n, c = (i + 2) % n;
      const cr = (X[b] - X[a]) * (Y[c] - Y[b]) - (Y[b] - Y[a]) * (X[c] - X[b]);
      if (Math.abs(cr) < 1e-7) continue; const s = cr > 0 ? 1 : -1;
      if (!sign) sign = s; else if (s !== sign) convex = false;
    }
    const out = [];
    if (convex) { for (let i = 1; i + 1 < n; i++) out.push(0, i, i + 1); return out; }
    V2.length = 0; for (let i = 0; i < n; i++) V2.push(new THREE.Vector2(X[i], Y[i]));
    let t; try { t = THREE.ShapeUtils.triangulateShape(V2, []); } catch { return out; }
    for (const f of t) out.push(f[0], f[1], f[2]);
    return out;
  }
  function fillPoly(X, Y, n, h0, ga, gb, ua, ub, va, vb, vc) {
    if (n < 3) return;
    const t = triangulate(X, Y, n); if (!t.length) return;
    grow(n, t.length); const b0 = nv;
    for (let i = 0; i < n; i++) V(X[i], Y[i], h0 + ga * X[i] + gb * Y[i], ua * X[i] + ub * Y[i], va * X[i] + vb * Y[i] + vc, 0);
    for (let i = 0; i < t.length; i += 3) tri(b0 + t[i], b0 + t[i + 1], b0 + t[i + 2]);
  }
  // vertical quad from a to b, bottom ha/hb, top ta/tb; normal must be set
  function vquad(ax, ay, bx, by, ha, hb, ta, tb, u0, u1, g0, wz) {
    grow(4, 6);
    const a = V(ax, ay, ha, u0, ha - g0, wz), b = V(bx, by, hb, u1, hb - g0, wz), c = V(bx, by, tb, u1, tb - g0, wz), d = V(ax, ay, ta, u0, ta - g0, wz);
    quad(a, b, c, d);
  }
  // oriented box (axis e = (ex, ey)), walls + top
  function box(cx, cy, ex, ey, hl, hw, y0, y1, style, seed, col, topCol) {
    const px = -ey, py = ex;
    const X = [cx - ex * hl - px * hw, cx + ex * hl - px * hw, cx + ex * hl + px * hw, cx - ex * hl + px * hw];
    const Y = [cy - ey * hl - py * hw, cy + ey * hl - py * hw, cy + ey * hl + py * hw, cy - ey * hl + py * hw];
    state(style, seed, 0, 40, col);
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) & 3, L = Math.hypot(X[j] - X[i], Y[j] - Y[i]) || 1;
      normal((Y[j] - Y[i]) / L, -(X[j] - X[i]) / L, 0); vquad(X[i], Y[i], X[j], Y[j], y0, y0, y1, y1, 0, L / 2, y0, 99);
    }
    if (topCol) { state(style, seed, 0, 40, topCol); normal(0, 0, 1); fillPoly(X, Y, 4, y1, 0, 0, 1, 0, 0, 1, 0); }
  }

  // ---- polygon helpers (plan, metres)
  const MAXN = 4096; const PX = new Float64Array(MAXN), PY = new Float64Array(MAXN);
  function loadRing(r) {   // -> n, fills PX/PY with a cleaned, counter-clockwise ring
    let n = 0; const m = Math.min(r.length >> 1, MAXN);
    for (let i = 0; i < m; i++) {
      const x = r[2 * i] / 10, y = r[2 * i + 1] / 10;
      if (n && Math.abs(x - PX[n - 1]) + Math.abs(y - PY[n - 1]) < 0.25) continue;
      PX[n] = x; PY[n] = y; n++;
    }
    while (n > 2 && Math.abs(PX[n - 1] - PX[0]) + Math.abs(PY[n - 1] - PY[0]) < 0.25) n--;
    // drop collinear points, spikes and very short edges
    for (let changed = true; changed && n > 3;) {
      changed = false;
      for (let i = 0; i < n && n > 3; i++) {
        const p = i ? i - 1 : n - 1, q = i + 1 === n ? 0 : i + 1;
        const ux = PX[i] - PX[p], uy = PY[i] - PY[p], vx = PX[q] - PX[i], vy = PY[q] - PY[i], lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
        if (lu < 0.3 || Math.abs(ux * vy - uy * vx) < 0.035 * lu * lv) { PX.copyWithin(i, i + 1, n); PY.copyWithin(i, i + 1, n); n--; i--; changed = true; }
      }
    }
    if (n < 3) return n;
    let A = 0; for (let i = 0; i < n; i++) { const j = (i + 1) % n; A += PX[i] * PY[j] - PX[j] * PY[i]; }
    if (A < 0) for (let i = 0, j = n - 1; i < j; i++, j--) { let t = PX[i]; PX[i] = PX[j]; PX[j] = t; t = PY[i]; PY[i] = PY[j]; PY[j] = t; }
    return n;
  }
  // mitred offset of the ring (d > 0 grows it); null when the result folds over
  function offset(X, Y, n, d) {
    const OX = new Array(n), OY = new Array(n);
    for (let i = 0; i < n; i++) {
      const p = (i + n - 1) % n, q = (i + 1) % n;
      let ax = X[i] - X[p], ay = Y[i] - Y[p], bx = X[q] - X[i], by = Y[q] - Y[i]; const la = Math.hypot(ax, ay) || 1, lb = Math.hypot(bx, by) || 1;
      ax /= la; ay /= la; bx /= lb; by /= lb;
      const n0x = ay, n0y = -ax, n1x = by, n1y = -bx, k = Math.max(0.35, 1 + n0x * n1x + n0y * n1y);
      OX[i] = X[i] + (n0x + n1x) * d / k; OY[i] = Y[i] + (n0y + n1y) * d / k;
    }
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      if ((OX[j] - OX[i]) * (X[j] - X[i]) + (OY[j] - OY[i]) * (Y[j] - Y[i]) <= 0.01) return null;
    }
    return [OX, OY];
  }
  function clip(X, Y, a, b, c) {   // keep a x + b y + c <= 0
    const n = X.length, OX = [], OY = [];
    for (let i = 0; i < n; i++) {
      const j = i + 1 === n ? 0 : i + 1, si = a * X[i] + b * Y[i] + c, sj = a * X[j] + b * Y[j] + c;
      if (si <= 0) { OX.push(X[i]); OY.push(Y[i]); }
      if ((si <= 0) !== (sj <= 0)) { const t = si / (si - sj); OX.push(X[i] + t * (X[j] - X[i])); OY.push(Y[i] + t * (Y[j] - Y[i])); }
    }
    // remove repeated points
    let k = 0;
    for (let i = 0; i < OX.length; i++) if (!k || Math.abs(OX[i] - OX[k - 1]) + Math.abs(OY[i] - OY[k - 1]) > 1e-3) { OX[k] = OX[i]; OY[k] = OY[i]; k++; }
    while (k > 1 && Math.abs(OX[k - 1] - OX[0]) + Math.abs(OY[k - 1] - OY[0]) < 1e-3) k--;
    OX.length = k; OY.length = k; return [OX, OY];
  }
  function inside(X, Y, n, x, y) {
    let c = false;
    for (let i = 0, j = n - 1; i < n; j = i++) if ((Y[i] > y) !== (Y[j] > y) && x < (X[j] - X[i]) * (y - Y[i]) / (Y[j] - Y[i]) + X[i]) c = !c;
    return c;
  }

  // ---- pitched roofs: roof height = EAVE + SL * min_i f_i(x, y), f_i = distance inward from an edge of the OBB
  const FA = new Float64Array(4), FB = new Float64Array(4), FC = new Float64Array(4); let FM = 0, EAVE = 0, SL = 0;
  const fmin = (x, y) => { let m = Infinity; for (let i = 0; i < FM; i++) { const f = FA[i] * x + FB[i] * y + FC[i]; if (f < m) m = f; } return m; };
  const roofH = (x, y) => EAVE + SL * fmin(x, y);
  const TB = new Float64Array(16);
  function breaks(ax, ay, bx, by) {   // parameters along a->b where the active roof plane changes (with 0 and 1)
    let k = 0; TB[k++] = 0;
    for (let i = 0; i < FM; i++) for (let j = i + 1; j < FM; j++) {
      const d0 = (FA[i] - FA[j]) * ax + (FB[i] - FB[j]) * ay + FC[i] - FC[j], d1 = (FA[i] - FA[j]) * bx + (FB[i] - FB[j]) * by + FC[i] - FC[j];
      if ((d0 > 0) === (d1 > 0) || d0 === d1) continue;
      const t = d0 / (d0 - d1); if (t < 1e-3 || t > 1 - 1e-3) continue;
      const x = ax + t * (bx - ax), y = ay + t * (by - ay), fi = FA[i] * x + FB[i] * y + FC[i];
      if (fi - fmin(x, y) < 1e-6) TB[k++] = t;
    }
    if (k > 2) { const s = Array.from(TB.subarray(1, k)).sort((p, q) => p - q); for (let i = 0; i < s.length; i++) TB[i + 1] = s[i]; }
    TB[k++] = 1; return k;
  }
  // strip along a->b whose top follows the roof (walls: from yb up; fascia: dh below the roof edge)
  function roofStrip(ax, ay, bx, by, yb, dh, nb, g0, wz) {
    const L = Math.hypot(bx - ax, by - ay); if (L < 0.02) return;
    normal((by - ay) / L, -(bx - ax) / L, 0);
    const k = breaks(ax, ay, bx, by);
    for (let i = 0; i + 1 < k; i++) {
      const t0 = TB[i], t1 = TB[i + 1], x0 = ax + t0 * (bx - ax), y0 = ay + t0 * (by - ay), x1 = ax + t1 * (bx - ax), y1 = ay + t1 * (by - ay);
      const h0 = roofH(x0, y0), h1 = roofH(x1, y1);
      vquad(x0, y0, x1, y1, dh ? h0 - dh : yb, dh ? h1 - dh : yb, h0, h1, t0 * nb, t1 * nb, g0, wz);
    }
  }
  // ridge / hip tiles: a low triangular prism along p->q (3D), clipped to the roof outline
  function ridge(ox, oy, on, ax, ay, ah, bx, by, bh, col, seed) {
    const L = Math.hypot(bx - ax, by - ay); if (L < 0.3) return;
    // clip the segment to the polygon (keep the longest inside interval)
    const ts = [0, 1];
    for (let i = 0; i < on; i++) {
      const j = (i + 1) % on, ex = ox[j] - ox[i], ey = oy[j] - oy[i], den = (bx - ax) * ey - (by - ay) * ex; if (Math.abs(den) < 1e-9) continue;
      const t = ((ox[i] - ax) * ey - (oy[i] - ay) * ex) / den, s = ((ox[i] - ax) * (by - ay) - (oy[i] - ay) * (bx - ax)) / den;
      if (t > 0 && t < 1 && s >= 0 && s <= 1) ts.push(t);
    }
    ts.sort((p, q) => p - q);
    const dx = (bx - ax) / L, dy = (by - ay) / L, w = 0.17, hc = 0.16;
    state(PLAIN, seed, 0, 0, col);
    for (let i = 0; i + 1 < ts.length; i++) {
      const tm = (ts[i] + ts[i + 1]) / 2; if (ts[i + 1] - ts[i] < 0.02 || !inside(ox, oy, on, ax + tm * (bx - ax), ay + tm * (by - ay))) continue;
      const x0 = ax + ts[i] * (bx - ax), y0 = ay + ts[i] * (by - ay), h0 = ah + ts[i] * (bh - ah), x1 = ax + ts[i + 1] * (bx - ax), y1 = ay + ts[i + 1] * (by - ay), h1 = ah + ts[i + 1] * (bh - ah);
      for (const sgn of [1, -1]) {
        const sx = -dy * sgn, sy = dx * sgn; normal(sx * hc, sy * hc, w);
        grow(4, 6);
        const a = V(x0 + sx * w, y0 + sy * w, h0 - 0.04, 0, 0, 0), b = V(x1 + sx * w, y1 + sy * w, h1 - 0.04, 0, 0, 0), c = V(x1, y1, h1 + hc, 0, 0, 0), d = V(x0, y0, h0 + hc, 0, 0, 0);
        quad(a, b, c, d);
      }
    }
  }

  // ---- per-wall street test: width of a street right in front of wall a->b (0 = none)
  const facing = (ax, ay, bx, by) => {
    const L = Math.hypot(bx - ax, by - ay); if (L < 2.5) return 0;
    const mx = (ax + bx) / 2 + (by - ay) / L * 2, my = (ay + by) / 2 - (bx - ax) / L * 2;
    return nearRoad(mx, my, 3);
  };

  const stats = { input: BLD.r.length, repeats: BLD.r.length - order.length, house: 0, flat: 0, shed: 0, shopWalls: 0 };
  for (const b of order) {
    const r = BLD.r[b];
    const n = loadRing(r); if (n < 3) continue;
    // area, centroid
    let A = 0, cx = 0, cy = 0;
    const rx = PX[0], ry = PY[0];
    for (let i = 0; i < n; i++) { const j = (i + 1) % n, xi = PX[i] - rx, yi = PY[i] - ry, xj = PX[j] - rx, yj = PY[j] - ry, c = xi * yj - xj * yi; A += c; cx += (xi + xj) * c; cy += (yi + yj) * c; }
    if (A < 1e-3) continue;
    cx = cx / (3 * A) + rx; cy = cy / (3 * A) + ry; A /= 2;
    // oriented bounding box (minimum area over the edge directions)
    let best = Infinity, ex = 1, ey = 0, s0 = 0, s1 = 0, t0 = 0, t1 = 0;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n; let dx = PX[j] - PX[i], dy = PY[j] - PY[i]; const l = Math.hypot(dx, dy); if (l < 1e-6) continue; dx /= l; dy /= l;
      let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
      for (let k = 0; k < n; k++) { const x = PX[k] - cx, y = PY[k] - cy, s = x * dx + y * dy, t = -x * dy + y * dx; if (s < a0) a0 = s; if (s > a1) a1 = s; if (t < b0) b0 = t; if (t > b1) b1 = t; }
      const ar = (a1 - a0) * (b1 - b0);
      if (ar < best - 1e-6) { best = ar; ex = dx; ey = dy; s0 = a0; s1 = a1; t0 = b0; t1 = b1; }
    }
    const R = rng((Math.round(cx * 10) * 73856093) ^ (Math.round(cy * 10) * 19349663) ^ 0x5bd1e995), seed = (R() * 256) | 0;
    // e1 = long axis
    let hl = (s1 - s0) / 2, hw = (t1 - t0) / 2, ocx = cx + ex * (s0 + s1) / 2 - ey * (t0 + t1) / 2, ocy = cy + ey * (s0 + s1) / 2 + ex * (t0 + t1) / 2;
    if (hw > hl * (R() < 0.5 && hw < hl * 1.12 ? 0.9 : 1)) { const t = hl; hl = hw; hw = t; const ux = ex; ex = -ey; ey = ux; }
    const rect = A / Math.max(1e-6, 4 * hl * hw);
    const g0 = hAt(cx, cy);
    let gmin = g0;
    for (const [sx, sy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) gmin = Math.min(gmin, hAt(ocx + ex * hl * sx - ey * hw * sy, ocy + ey * hl * sx + ex * hw * sy));
    const yb = gmin - 1.0, h = Math.max(2.5, BLD.h[b] / 10), kind = BLD.k[b];

    // ------------------------------------------------------------ sheds / carports: roof on posts
    if (kind === 2) {
      stats.shed++;
      const roofC = pick(SHED_ROOF, R()), top = g0 + Math.min(h, 3.4 + R() * 0.8), sl = 0.05 + R() * 0.05;
      // mono-pitch plane rising across the short axis
      // f = hw - sg * dot(p - c, e2): 0 on one long side, 2 hw on the other
      const sg = R() < 0.5 ? 1 : -1;
      FM = 1; FA[0] = sg * ey; FB[0] = -sg * ex; FC[0] = hw + sg * (-ey * ocx + ex * ocy);
      EAVE = top - sl * hw; SL = sl;
      const o = offset(PX, PY, n, 0.25) || [Array.from(PX.subarray(0, n)), Array.from(PY.subarray(0, n))];
      state(ROOF, seed, R_SHED, 0, roofC); normal(-SL * FA[0], -SL * FB[0], 1);
      fillPoly(o[0], o[1], n, EAVE + SL * FC[0], SL * FA[0], SL * FB[0], -FB[0], FA[0], FA[0], FB[0], FC[0]);
      state(PLAIN, seed, 0, 0, shade(roofC, 0.8));
      for (let i = 0; i < n; i++) { const j = (i + 1) % n; roofStrip(o[0][i], o[1][i], o[0][j], o[1][j], 0, 0.14, 1, g0, 0); }
      // posts (two crossed thin panels) at the corners and every ~5 m along the edges
      state(PLAIN, seed, 0, 0, [132, 135, 137]);
      for (let i = 0, cnt = 0; i < n && cnt < 16; i++) {
        const j = (i + 1) % n, L = Math.hypot(PX[j] - PX[i], PY[j] - PY[i]), m = Math.max(1, Math.round(L / 5));
        for (let k = 0; k < m && cnt < 16; k++, cnt++) {
          const t = k / m, x = PX[i] + t * (PX[j] - PX[i]), y = PY[i] + t * (PY[j] - PY[i]), dc = Math.max(0.15, Math.hypot(cx - x, cy - y));
          const px = x + (cx - x) * 0.15 / dc, py = y + (cy - y) * 0.15 / dc, top = roofH(px, py) - 0.1;
          normal(ey, -ex, 0); vquad(px - ex * 0.06, py - ey * 0.06, px + ex * 0.06, py + ey * 0.06, yb, yb, top, top, 0, 0, 0, 0);
          normal(ex, ey, 0); vquad(px + ey * 0.06, py - ex * 0.06, px - ey * 0.06, py + ex * 0.06, yb, yb, top, top, 0, 0, 0, 0);
        }
      }
      continue;
    }

    // ------------------------------------------------------------ shops near the wide streets
    const wide = wideRoad(cx, cy);
    const central = Math.hypot(cx + 200, cy + 150) < 420;   // old shopping streets west/south-west of the station
    const shopP = wide ? (kind === 1 ? 0.8 : 0.6) : central ? 0.3 : 0;
    const isShop = A >= 25 && R() < shopP;
    const wallRoad = new Float32Array(n);
    if (isShop) for (let i = 0; i < n; i++) { const j = (i + 1) % n; wallRoad[i] = facing(PX[i], PY[i], PX[j], PY[j]); }
    const shopMinW = wide ? 5 : 4;

    // ------------------------------------------------------------ pitched-roof houses (and low-pitch metal factory roofs)
    const small = A <= 320 && rect >= 0.6 && hw >= 1.5 && n <= 16;
    const factory = !small && A <= 1500 && rect >= 0.86 && hw <= 15 && R() < 0.7;
    const flatShop = isShop && R() < 0.45;   // 看板建築: shop houses with a flat facade
    if (kind === 0 && (small && !flatShop || factory)) {
      stats.house++;
      const metal = factory || R() < 0.22, hip = !factory && R() < (hl / hw > 2.2 ? 0.25 : 0.55);
      const roofC = metal ? pick(METAL_ROOF, R()) : pick(TILE_ROOF, R());
      const wallC = factory ? pick(LOW_WALL, R()) : pick(HOUSE_WALL, R());
      let s = factory ? 0.14 + R() * 0.08 : metal ? 0.3 + R() * 0.1 : 0.4 + R() * 0.12;
      const rise = Math.min(s * hw, factory ? 2.6 : 3.2); s = rise / hw;
      const storeys = factory ? 1 : h < 6.6 ? 1 : h < 9.8 ? 2 : 3;
      const eave = g0 + (factory ? Math.max(4.5, h - rise * 0.6) : storeys * 2.9 + 0.45 + (R() - 0.5) * 0.3);
      const ov = factory ? 0.3 : metal ? 0.35 : 0.45 + R() * 0.15;
      // roof planes: distance inward from the two long sides (and the two ends for a hip roof)
      const dex = -ey, dey = ex, pc = -(dex * ocx + dey * ocy), qc = -(ex * ocx + ey * ocy);
      FM = hip ? 4 : 2; EAVE = eave; SL = s;
      FA[0] = -dex; FB[0] = -dey; FC[0] = hw - pc;      // hw - dot(p - c, e2)
      FA[1] = dex; FB[1] = dey; FC[1] = hw + pc;        // hw + dot(p - c, e2)
      if (hip) { FA[2] = -ex; FB[2] = -ey; FC[2] = hl - qc; FA[3] = ex; FB[3] = ey; FC[3] = hl + qc; }
      // walls up to the roof
      const bay = factory ? 3.6 : 1.8 + R() * 0.5, wstyle = factory ? LOW : HOUSE;
      // entrance on the wall facing a street (else the longest wall)
      let dw = -1, ds = 0;
      if (!factory) for (let i = 0; i < n; i++) {
        const j = (i + 1) % n, L = Math.hypot(PX[j] - PX[i], PY[j] - PY[i]); if (L < 2.4 || (isShop && wallRoad[i] >= shopMinW)) continue;
        const sc = L + (facing(PX[i], PY[i], PX[j], PY[j]) > 0 ? 100 : 0); if (sc > ds) { ds = sc; dw = i; }
      }
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n, L = Math.hypot(PX[j] - PX[i], PY[j] - PY[i]), nb = Math.max(1, Math.round(L / bay));
        const sh = isShop && wallRoad[i] >= shopMinW ? 2.9 + R() * 0.3 : 0;
        if (sh) stats.shopWalls++;
        const db = i === dw ? Math.floor(R() * nb) : -1;
        state(L < 1.4 ? PLAIN : wstyle, seed + i * 29, sh ? sh * 10 : db >= 0 ? 100 + db : 0, L / nb * 20, wallC);
        roofStrip(PX[i], PY[i], PX[j], PY[j], yb, 0, nb, g0, eave - g0);
        if (sh && R() < 0.45 && L > 3) awning(PX[i], PY[i], PX[j], PY[j], g0 + sh - 0.25, seed + i);
        if (db >= 0 && R() < 0.7) {   // small canopy (庇) over the door
          const t = (db + 0.5) / nb, dx = (PX[j] - PX[i]) / L, dy = (PY[j] - PY[i]) / L, px = PX[i] + t * (PX[j] - PX[i]) + dy * 0.4, py = PY[i] + t * (PY[j] - PY[i]) - dx * 0.4;
          const cc = R() < 0.5 ? shade(roofC, 0.95) : [222, 220, 214];
          box(px, py, dx, dy, Math.min(0.85, L / nb * 0.5), 0.4, g0 + 2.42, g0 + 2.52, PLAIN, seed, cc, cc);
        }
      }
      // first-floor balcony (ベランダ) on the sunny side of most two-storey houses
      if (storeys >= 2 && !factory && R() < 0.6) {
        let bi = -1, bs = 0;
        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n, L = Math.hypot(PX[j] - PX[i], PY[j] - PY[i]); if (L < 3.6 || (isShop && wallRoad[i] >= shopMinW)) continue;
          const sc = L * (0.35 + Math.max(0, (PX[j] - PX[i]) / L));
          if (sc > bs) { bs = sc; bi = i; }
        }
        if (bi >= 0) {
          const j = (bi + 1) % n, L = Math.hypot(PX[j] - PX[bi], PY[j] - PY[bi]), w = Math.min(L - 0.6, 2.4 + R() * 3.2), t0 = 0.3 + R() * (L - 0.6 - w);
          const rail = R(), front = rail < 0.4 ? shade(wallC, 1.02) : rail < 0.7 ? [92, 88, 82] : [214, 214, 210];
          balcony(PX[bi], PY[bi], PX[j], PY[j], t0, t0 + w, g0 + 0.45 + 2.9 - 0.15, 0.85 + R() * 0.2, 1.0, front, wallC, seed);
        }
      }
      // roof over the footprint grown by the eaves overhang, one planar piece per roof plane
      const o = offset(PX, PY, n, ov) || [Array.from(PX.subarray(0, n)), Array.from(PY.subarray(0, n))];
      const k = Math.sqrt(1 + s * s);
      state(ROOF, seed, metal ? R_METAL : R_TILE, 0, roofC);
      for (let i = 0; i < FM; i++) {
        let X = o[0], Y = o[1];
        for (let j = 0; j < FM && X.length >= 3; j++) if (j !== i) [X, Y] = clip(X, Y, FA[i] - FA[j], FB[i] - FB[j], FC[i] - FC[j]);
        if (X.length < 3) continue;
        normal(-s * FA[i], -s * FB[i], 1);
        fillPoly(X, Y, X.length, EAVE + s * FC[i], s * FA[i], s * FB[i], -FB[i], FA[i], FA[i] * k, FB[i] * k, FC[i] * k);
      }
      // fascia boards along the roof edge
      state(PLAIN, seed, 0, 0, metal ? shade(roofC, 0.85) : R() < 0.5 ? [228, 226, 220] : shade(roofC, 0.8));
      const on = o[0].length;
      for (let i = 0; i < on; i++) { const j = (i + 1) % on; roofStrip(o[0][i], o[1][i], o[0][j], o[1][j], 0, 0.2, 1, g0, 0); }
      // ridge tiles
      if (!metal) {
        const rc = shade(roofC, 0.78), top = eave + s * hw;
        if (!hip) ridge(o[0], o[1], on, ocx - ex * (hl + ov + 0.5), ocy - ey * (hl + ov + 0.5), top, ocx + ex * (hl + ov + 0.5), ocy + ey * (hl + ov + 0.5), top, rc, seed);
        else {
          const rl = Math.max(0, hl - hw), lo = eave - s * ov;
          if (rl > 0.2) ridge(o[0], o[1], on, ocx - ex * rl, ocy - ey * rl, top, ocx + ex * rl, ocy + ey * rl, top, rc, seed);
          for (const a of [-1, 1]) for (const c of [-1, 1]) {
            const kx = ocx + ex * a * (hl + ov) + dex * c * (hw + ov), ky = ocy + ey * a * (hl + ov) + dey * c * (hw + ov);
            ridge(o[0], o[1], on, kx, ky, lo, ocx + ex * a * rl, ocy + ey * a * rl, top, rc, seed);
          }
        }
      }
      continue;
    }

    // ------------------------------------------------------------ flat roofs: concrete buildings, stores, factories, shop houses
    stats.flat++;
    const big = A > (kind === 1 ? 1600 : 450) && h < 16;
    let style, wallC, par, bay, roofC = pick(FLAT_ROOF, R());
    if (kind === 1) {
      const apt = !big && !isShop && R() < (hl / hw > 1.8 ? 0.6 : 0.4);
      style = big ? (R() < 0.5 ? OFFICE : LOW) : apt ? APT : OFFICE;
      wallC = style === LOW ? pick(LOW_WALL, R()) : pick(CONC_WALL, R());
      par = 0.9; bay = style === APT ? 3.2 + R() * 0.6 : 1.8 + R() * 0.4;
    } else if (big) { style = LOW; wallC = pick(LOW_WALL, R()); par = 0.6; bay = 3.6; roofC = R() < 0.4 ? pick(SHED_ROOF, R()) : roofC; }
    else { style = HOUSE; wallC = R() < 0.5 ? pick(HOUSE_WALL, R()) : pick(CONC_WALL, R()); par = 0.5; bay = 1.9 + R() * 0.4; }
    const top = g0 + h, roofY = top - par, band = style === LOW && h > 5 && R() < 0.45;
    // balconies on the longest wall facing the sun (south-ish) of apartment blocks
    let balc = -1;
    if (style === APT && h > 6) {
      let bs = 0;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n, L = Math.hypot(PX[j] - PX[i], PY[j] - PY[i]); if (L < 7) continue;
        const south = (PX[j] - PX[i]) / L;   // outward normal's southward component
        const sc = L * (0.4 + Math.max(0, south));
        if (sc > bs) { bs = sc; balc = i; }
      }
    }
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n, L = Math.hypot(PX[j] - PX[i], PY[j] - PY[i]);
      const st = L < 1.4 ? PLAIN : i === balc ? BALC : style, bw = i === balc ? 3.4 : bay, nb = Math.max(1, Math.round(L / bw));
      const sh = isShop && wallRoad[i] >= shopMinW && i !== balc ? (kind === 1 ? 3.6 + R() * 0.6 : 3.0 + R() * 0.3) : 0;
      if (sh) stats.shopWalls++;
      state(st, band ? seed : seed + i * 29, sh ? sh * 10 : band ? 250 : 0, L / nb * 20, wallC); normal((PY[j] - PY[i]) / L, -(PX[j] - PX[i]) / L, 0);
      vquad(PX[i], PY[i], PX[j], PY[j], yb, yb, top, top, 0, nb, g0, roofY - g0);
      if (sh && L > 3) {
        if (kind === 0 && R() < 0.4) awning(PX[i], PY[i], PX[j], PY[j], g0 + sh - 0.25, seed + i);
        else if (R() < (kind === 1 ? 0.55 : 0.3) && top - g0 > sh + 3) vsign(PX[i], PY[i], PX[j], PY[j], g0 + sh + 0.4, Math.min(top - 0.6, g0 + sh + 2.5 + R() * 4), R(), seed + i);
      }
      if (i === balc) balconies(PX[i], PY[i], PX[j], PY[j], g0, top, roofY, wallC, seed);
    }
    // parapet: cap + inner face, roof inside it
    const ins = par > 0 && hw > 1.5 ? offset(PX, PY, n, -0.25) : null;
    const capC = shade(wallC, 1.04);
    if (ins) {
      const [IXs, IYs] = ins;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        state(PLAIN, seed, 0, 0, capC); normal(0, 0, 1);
        grow(4, 6); quad(V(PX[i], PY[i], top, 0, 0, 0), V(PX[j], PY[j], top, 0, 0, 0), V(IXs[j], IYs[j], top, 0, 0, 0), V(IXs[i], IYs[i], top, 0, 0, 0));
        const L = Math.hypot(IXs[j] - IXs[i], IYs[j] - IYs[i]) || 1;
        state(PLAIN, seed, 0, 0, shade(wallC, 0.9)); normal(-(IYs[j] - IYs[i]) / L, (IXs[j] - IXs[i]) / L, 0);
        vquad(IXs[i], IYs[i], IXs[j], IYs[j], roofY, roofY, top, top, 0, 1, g0, 0);
      }
      state(ROOF, seed, R_FLAT, 0, roofC); normal(0, 0, 1); fillPoly(IXs, IYs, n, roofY, 0, 0, 1, 0, 0, 1, 0);
    } else { state(ROOF, seed, R_FLAT, 0, roofC); normal(0, 0, 1); fillPoly(PX, PY, n, roofY, 0, 0, 1, 0, 0, 1, 0); }
    // rooftop: stair/lift penthouse and equipment
    if (hw > 3.5 && (kind === 1 && A > 120 && R() < 0.75)) {
      const pl = Math.min(3.2, hl * 0.3), pw = Math.min(2.6, hw * 0.4), fx = (R() - 0.5) * (hl - pl) * 0.8, fy = (R() - 0.5) * (hw - pw) * 0.8;
      const px = ocx + ex * fx - ey * fy, py = ocy + ey * fx + ex * fy;
      let ok = true; for (const [a, c] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) if (!inside(PX, PY, n, px + ex * pl * a - ey * pw * c, py + ey * pl * a + ex * pw * c)) ok = false;
      if (ok) box(px, py, ex, ey, pl, pw, roofY, roofY + 2.9, PLAIN, seed, shade(wallC, 0.97), capC);
    }
    if (A > 250 && hw > 4 && (kind === 1 || big)) {
      const cnt = Math.min(kind === 1 ? 5 : 9, Math.floor(A / 300)), uc = [[196, 198, 196], [170, 174, 175], [214, 212, 205]][seed % 3];
      for (let k = 0; k < cnt; k++) {
        const ul = 0.6 + R() * 1.0, uw = 0.5 + R() * 0.6, fx = (R() * 2 - 1) * (hl - ul - 1), fy = (R() * 2 - 1) * (hw - uw - 1);
        const px = ocx + ex * fx - ey * fy, py = ocy + ey * fx + ex * fy;
        let ok = true; for (const [a, c] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) if (!inside(PX, PY, n, px + ex * (ul + 0.6) * a - ey * (uw + 0.6) * c, py + ey * (ul + 0.6) * a + ex * (uw + 0.6) * c)) ok = false;
        if (ok) box(px, py, ex, ey, ul, uw, roofY, roofY + 0.9 + R() * 0.8, PLAIN, seed, uc, shade(uc, 1.05));
      }
    }
  }

  // ---- shop-front awning (テント) sloping out from the wall
  function awning(ax, ay, bx, by, y, seed) {
    const L = Math.hypot(bx - ax, by - ay), dx = (bx - ax) / L, dy = (by - ay) / L, ox = dy, oy = -dx, d = 0.9, inset = Math.min(0.3, L * 0.1);
    const x0 = ax + dx * inset, y0 = ay + dy * inset, x1 = bx - dx * inset, y1 = by - dy * inset;
    const col = pick(AWNING, ((seed * 2654435761) >>> 0) / 4294967296);
    state(PLAIN, seed, 0, 0, col); normal(ox * 0.4, oy * 0.4, 1);
    grow(8, 12);
    quad(V(x0, y0, y, 0, 0, 0), V(x1, y1, y, 0, 0, 0), V(x1 + ox * d, y1 + oy * d, y - 0.45, 0, 0, 0), V(x0 + ox * d, y0 + oy * d, y - 0.45, 0, 0, 0));
    state(PLAIN, seed, 0, 0, shade(col, 0.9)); normal(ox, oy, 0);
    vquad(x0 + ox * d, y0 + oy * d, x1 + ox * d, y1 + oy * d, y - 0.75, y - 0.75, y - 0.45, y - 0.45, 0, 1, 0, 0);
  }
  // ---- vertical sign board (袖看板) standing out from the wall near one end
  function vsign(ax, ay, bx, by, y0, y1, r, seed) {
    if (y1 - y0 < 1.5) return;
    const L = Math.hypot(bx - ax, by - ay), dx = (bx - ax) / L, dy = (by - ay) / L, ox = dy, oy = -dx, t = r < 0.5 ? 0.7 : L - 0.7;
    const cx = ax + dx * t + ox * 0.55, cy = ay + dy * t + oy * 0.55;
    const col = pick(SIGN_COL, r * 0.999);
    box(cx, cy, ox, oy, 0.45, 0.13, y0, y1, SIGN, seed, col, shade(col, 0.8));
  }
  // ---- one balcony: slab + solid railing (height rh) standing out D metres from the wall between t0 and t1 (metres along a->b)
  function balcony(ax, ay, bx, by, t0, t1, y, D, rh, front, wallC, seed) {
    const L = Math.hypot(bx - ax, by - ay), dx = (bx - ax) / L, dy = (by - ay) / L, ox = dy, oy = -dx;
    const x0 = ax + dx * t0, y0 = ay + dy * t0, x1 = ax + dx * t1, y1 = ay + dy * t1;
    const X0 = x0 + ox * D, Y0 = y0 + oy * D, X1 = x1 + ox * D, Y1 = y1 + oy * D, lo = y - 0.22, hi = y + rh;
    // front and ends of the railing
    state(PLAIN, seed, 0, 0, front); normal(ox, oy, 0); vquad(X0, Y0, X1, Y1, lo, lo, hi, hi, 0, 1, 0, 0);
    state(PLAIN, seed, 0, 0, shade(front, 0.92));
    normal(-dx, -dy, 0); vquad(x0, y0, X0, Y0, lo, lo, hi, hi, 0, 1, 0, 0);
    normal(dx, dy, 0); vquad(X1, Y1, x1, y1, lo, lo, hi, hi, 0, 1, 0, 0);
    // inner face of the railing, floor, cap and underside
    state(PLAIN, seed, 0, 0, shade(front, 0.85)); normal(-ox, -oy, 0);
    const ix0 = X0 - ox * 0.1, iy0 = Y0 - oy * 0.1, ix1 = X1 - ox * 0.1, iy1 = Y1 - oy * 0.1;
    vquad(ix1, iy1, ix0, iy0, y, y, hi, hi, 0, 1, 0, 0);
    grow(12, 18);
    state(PLAIN, seed, 0, 0, shade(wallC, 0.72)); normal(0, 0, 1);
    quad(V(x0, y0, y, 0, 0, 0), V(x1, y1, y, 0, 0, 0), V(ix1, iy1, y, 0, 0, 0), V(ix0, iy0, y, 0, 0, 0));
    state(PLAIN, seed, 0, 0, shade(front, 1.05));
    quad(V(ix0, iy0, hi, 0, 0, 0), V(ix1, iy1, hi, 0, 0, 0), V(X1, Y1, hi, 0, 0, 0), V(X0, Y0, hi, 0, 0, 0));
    state(PLAIN, seed, 0, 0, shade(wallC, 0.82)); normal(0, 0, -1);
    quad(V(x0, y0, lo, 0, 0, 0), V(X0, Y0, lo, 0, 0, 0), V(X1, Y1, lo, 0, 0, 0), V(x1, y1, lo, 0, 0, 0));
  }
  // ---- apartment balconies on every floor above the ground floor
  function balconies(ax, ay, bx, by, g0, top, roofY, wallC, seed) {
    const L = Math.hypot(bx - ax, by - ay), glass = (seed & 3) === 0, front = glass ? [178, 190, 196] : shade(wallC, 1.03);
    for (let f = 1; ; f++) {
      const y = g0 + 0.3 + f * 3.0; if (y + 1.1 > roofY - 0.4) break;
      balcony(ax, ay, bx, by, 0.35, L - 0.35, y, 1.15, 1.1, front, wallC, seed);
    }
  }

  // ---- one mesh
  const fit = (a, n) => (n > a.length * 0.8 ? a.subarray(0, n) : a.slice(0, n));   // avoid a copy when the buffer is nearly full
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(fit(P, nv * 3), 3));
  g.setAttribute('normal', new THREE.BufferAttribute(fit(NR, nv * 3), 3, true));
  g.setAttribute('aBw', new THREE.BufferAttribute(fit(WB, nv * 3), 3));
  g.setAttribute('aBp', new THREE.BufferAttribute(fit(Q, nv * 4), 4));
  g.setAttribute('aBc', new THREE.BufferAttribute(fit(CC, nv * 3), 3, true));
  g.setIndex(new THREE.BufferAttribute(fit(IX, ni), 1));
  // bounding sphere from the footprint extents (cheaper than scanning every vertex)
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, h0 = Infinity, h1 = -Infinity;
  for (const b of order) { const r = BLD.r[b]; x0 = Math.min(x0, r[0] / 10); x1 = Math.max(x1, r[0] / 10); y0 = Math.min(y0, r[1] / 10); y1 = Math.max(y1, r[1] / 10); }
  for (let k = 1; k < nv * 3; k += 3 * 97) { h0 = Math.min(h0, P[k]); h1 = Math.max(h1, P[k]); }
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3((x0 + x1) / 2, (h0 + h1) / 2, -(y0 + y1) / 2), Math.hypot(x1 - x0, y1 - y0, h1 - h0) / 2 + 150);
  const mesh = new THREE.Mesh(g, buildingMaterial(THREE));
  const group = new THREE.Group(); group.add(mesh);
  group.userData.stats = { ...stats, vertices: nv, triangles: ni / 3, ms: Math.round(performance.now() - T0) };
  group.userData.night = 0;
  return group;
}

export function setBuildingsNight(group, night) {
  group.userData.night = night;
  for (const m of group.children) {
    const u = m.material?.userData?.uNight || m.material?.uniforms?.uNight; if (u) u.value = night;
  }
}
