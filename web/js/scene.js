// 3D map of the real town: terrain (GSI DEM), buildings, roads at their real width, the crowd density on every
// street (colour and height), people, and the measures placed by the user (guards, arrows, closures, opened roads).
// World axes: X = east, Y = up, Z = south (so north is -Z).
import * as THREE from '../vendor/three/build/three.module.min.js';

export const LEVELS = [
  { max: 1, name: 'すいている', color: '#2fb36d' },
  { max: 2, name: 'ややこんでいる', color: '#f2c318' },
  { max: 3.5, name: 'こんでいる', color: '#f5891f' },
  { max: 5, name: '危険', color: '#e53935' },
  { max: 99, name: 'とても危険', color: '#8e1238' },
];
const TEX_W = 128;

export class MapScene {
  constructor(canvas, labelLayer, city, net) {
    this.city = city; this.net = net; this.labelLayer = labelLayer;
    const r = this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
    r.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    r.outputColorSpace = THREE.SRGBColorSpace;
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(38, 1, 2, 12000);
    this.view = { tx: -200, tz: 260, dist: 1450, yaw: 0.35, pitch: 0.95 };
    this.goal = { ...this.view };
    this.hemi = new THREE.HemisphereLight(0xffffff, 0xd8d2c4, 1.6); this.scene.add(this.hemi);
    this.sun = new THREE.DirectionalLight(0xfff4e0, 1.6); this.sun.position.set(-600, 900, 400); this.scene.add(this.sun);
    this.scene.fog = new THREE.Fog(0xe8edf2, 2500, 9000);
    this.dem = city.dem;
    this.buildTerrain(); this.buildWater(); this.buildRoads(); this.buildBuildings(); this.buildRail();
    this.buildDensity(); this.buildPeople(); this.buildLabels();
    this.overlay = new THREE.Group(); this.scene.add(this.overlay);
    this.fx = this.buildFireworks();
    this.resize(); window.addEventListener('resize', () => this.resize());
    this.clock = new THREE.Clock();
  }
  // -------------------------------------------------------------- ground height (GSI DEM 10 m grid)
  hAt(x, y) {
    const d = this.dem, gx = (x - d.x0 / 10) / d.cell, gy = (y - d.y0 / 10) / d.cell;
    const i = Math.max(0, Math.min(d.w - 2, Math.floor(gx))), j = Math.max(0, Math.min(d.h - 2, Math.floor(gy)));
    const fx = Math.max(0, Math.min(1, gx - i)), fy = Math.max(0, Math.min(1, gy - j));
    const z = (a, b) => { const v = d.z[(j + b) * d.w + i + a]; return v === -32768 ? 0 : Math.max(0, v / 10); };
    return (z(0, 0) * (1 - fx) + z(1, 0) * fx) * (1 - fy) + (z(0, 1) * (1 - fx) + z(1, 1) * fx) * fy;
  }
  buildTerrain() {
    const d = this.dem, pos = new Float32Array(d.w * d.h * 3), col = new Float32Array(d.w * d.h * 3), idx = [];
    const land = new THREE.Color('#eeebe3'), hill = new THREE.Color('#d3dcc4'), sea = new THREE.Color('#a9cde6');
    for (let j = 0; j < d.h; j++) for (let i = 0; i < d.w; i++) {
      const k = j * d.w + i, v = d.z[k], x = d.x0 / 10 + i * d.cell, y = d.y0 / 10 + j * d.cell;
      const h = v === -32768 ? -0.6 : Math.max(0, v / 10);
      pos.set([x, h, -y], k * 3);
      const c = v === -32768 ? sea : land.clone().lerp(hill, Math.min(1, Math.max(0, (h - 6) / 40)));
      col.set([c.r, c.g, c.b], k * 3);
      if (i < d.w - 1 && j < d.h - 1) idx.push(k, k + d.w, k + 1, k + 1, k + d.w, k + d.w + 1);
    }
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.BufferAttribute(col, 3)); g.setIndex(idx); g.computeVertexNormals();
    this.terrain = new THREE.Mesh(g, new THREE.MeshLambertMaterial({ vertexColors: true })); this.scene.add(this.terrain);
    const big = new THREE.Mesh(new THREE.PlaneGeometry(40000, 40000), new THREE.MeshLambertMaterial({ color: '#a9cde6' }));
    big.rotation.x = -Math.PI / 2; big.position.y = -1.2; this.scene.add(big); this.seaPlane = big;
  }
  buildWater() {
    const shapes = [];
    for (const r of this.city.water) { const pts = []; for (let i = 0; i < r.length; i += 2) pts.push(new THREE.Vector2(r[i] / 10, r[i + 1] / 10)); if (pts.length > 2) shapes.push(new THREE.Shape(pts)); }
    const g = new THREE.ShapeGeometry(shapes); g.rotateX(-Math.PI / 2); g.scale(1, 1, 1);
    // ShapeGeometry is in the XY plane; rotateX(-90) maps y -> -z, which is what we want
    const m = new THREE.Mesh(g, new THREE.MeshLambertMaterial({ color: '#9fc8e4' })); m.position.y = 0.05; this.scene.add(m); this.water = m;
  }
  // ribbon along a polyline: returns arrays to merge
  ribbon(pts, w, lift, out, extra) {
    const n = pts.length; if (n < 2) return;
    for (let i = 0; i + 1 < n; i++) {
      const [ax, ay] = pts[i], [bx, by] = pts[i + 1], L = Math.hypot(bx - ax, by - ay) || 1, nx = -(by - ay) / L * w / 2, ny = (bx - ax) / L * w / 2;
      const ha = this.hAt(ax, ay) + lift, hb = this.hAt(bx, by) + lift, b0 = out.pos.length / 3;
      out.pos.push(ax + nx, ha, -(ay + ny), ax - nx, ha, -(ay - ny), bx + nx, hb, -(by + ny), bx - nx, hb, -(by - ny));
      out.idx.push(b0, b0 + 1, b0 + 2, b0 + 2, b0 + 1, b0 + 3);
      if (extra) extra(out, b0, i);
    }
  }
  disc(x, y, r, lift, out, extra) {
    const b0 = out.pos.length / 3, h = this.hAt(x, y) + lift; out.pos.push(x, h, -y);
    for (let k = 0; k <= 12; k++) { const a = k / 12 * Math.PI * 2; out.pos.push(x + Math.cos(a) * r, h, -(y + Math.sin(a) * r)); if (k) out.idx.push(b0, b0 + k, b0 + k + 1); }
    if (extra) extra(out, b0, 14);
  }
  mesh(out, mat, attrs = {}) {
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(out.pos, 3));
    for (const [k, [arr, n]] of Object.entries(attrs)) g.setAttribute(k, new THREE.Float32BufferAttribute(arr, n));
    g.setIndex(out.idx); g.computeVertexNormals(); return new THREE.Mesh(g, mat);
  }
  buildRoads() {
    const net = this.net, out = { pos: [], idx: [] }, col = [];
    const cMajor = new THREE.Color('#fff4d2'), cNorm = new THREE.Color('#ffffff'), cGuess = new THREE.Color('#f4efe6');
    const nodeW = new Float64Array(net.nN);
    for (let e = 0; e < net.nE; e++) {
      const c = net.ctg[e] === 0 || net.ctg[e] === 1 ? cMajor : net.src[e] === 3 ? cGuess : cNorm;
      this.ribbon(net.geom[e], net.w[e], 0.12, out, (o, b0) => { for (let k = 0; k < 4; k++) col.push(c.r, c.g, c.b); });
      nodeW[net.ea[e]] = Math.max(nodeW[net.ea[e]], net.w[e]); nodeW[net.eb[e]] = Math.max(nodeW[net.eb[e]], net.w[e]);
    }
    for (let i = 0; i < net.nN; i++) if (nodeW[i] > 0) this.disc(net.nx[i], net.ny[i], nodeW[i] / 2, 0.11, out, () => { for (let k = 0; k < 14; k++) col.push(cNorm.r, cNorm.g, cNorm.b); });
    this.roads = this.mesh(out, new THREE.MeshLambertMaterial({ vertexColors: true }), { color: [col, 3] });
    this.roads.renderOrder = 1; this.scene.add(this.roads);
  }
  buildBuildings() {
    const B = this.city.buildings, pos = [], col = [], idx = [];
    const wall = [new THREE.Color('#e4e2dc'), new THREE.Color('#d9dce2'), new THREE.Color('#e8e1d4')], roof = [new THREE.Color('#f3f1ec'), new THREE.Color('#eef0f3'), new THREE.Color('#efe9dd')];
    for (let b = 0; b < B.r.length; b++) {
      const r = B.r[b], n = r.length / 2; if (n < 3) continue;
      const pts = []; let cx = 0, cy = 0; for (let i = 0; i < n; i++) { pts.push(new THREE.Vector2(r[2 * i] / 10, r[2 * i + 1] / 10)); cx += r[2 * i] / 10; cy += r[2 * i + 1] / 10; }
      const base = this.hAt(cx / n, cy / n) - 0.3, top = base + 0.3 + B.h[b] / 10, k = B.k[b];
      // walls (darker at the foot: cheap ambient occlusion)
      for (let i = 0; i < n; i++) {
        const a = pts[i], c = pts[(i + 1) % n], v0 = pos.length / 3;
        pos.push(a.x, base, -a.y, c.x, base, -c.y, a.x, top, -a.y, c.x, top, -c.y);
        const lo = wall[k].clone().multiplyScalar(0.78), hi = wall[k];
        col.push(lo.r, lo.g, lo.b, lo.r, lo.g, lo.b, hi.r, hi.g, hi.b, hi.r, hi.g, hi.b);
        idx.push(v0, v0 + 1, v0 + 2, v0 + 2, v0 + 1, v0 + 3);
      }
      // roof
      let tri; try { tri = THREE.ShapeUtils.triangulateShape(pts, []); } catch { continue; }
      const v0 = pos.length / 3; for (const p of pts) { pos.push(p.x, top, -p.y); col.push(roof[k].r, roof[k].g, roof[k].b); }
      for (const t of tri) idx.push(v0 + t[0], v0 + t[2], v0 + t[1]);
    }
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3)); g.setIndex(idx); g.computeVertexNormals();
    this.buildings = new THREE.Mesh(g, new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide })); this.scene.add(this.buildings);
  }
  buildRail() {
    const out = { pos: [], idx: [] };
    for (const r of this.city.rail) { const pts = []; for (let i = 0; i < r.length; i += 2) pts.push([r[i] / 10, r[i + 1] / 10]); this.ribbon(pts, 3.2, 0.3, out); }
    const m = this.mesh(out, new THREE.MeshLambertMaterial({ color: '#b9b4ad' })); this.scene.add(m);
  }
  // -------------------------------------------------------------- density: colour band on the road + a "wall" whose height is the density
  buildDensity() {
    const net = this.net, rows = Math.ceil(net.nE / TEX_W);
    this.densData = new Float32Array(TEX_W * rows);
    this.densTex = new THREE.DataTexture(this.densData, TEX_W, rows, THREE.RedFormat, THREE.FloatType); this.densTex.needsUpdate = true;
    const band = { pos: [], idx: [] }, bandE = [], wall = { pos: [], idx: [] }, wallE = [], wallTop = [];
    for (let e = 0; e < net.nE; e++) {
      this.ribbon(net.geom[e], Math.max(1.6, net.w[e] * 0.92), 0.3, band, () => { bandE.push(e, e, e, e); });
      const pts = net.geom[e];
      for (let i = 0; i + 1 < pts.length; i++) {
        const [ax, ay] = pts[i], [bx, by] = pts[i + 1], ha = this.hAt(ax, ay) + 0.3, hb = this.hAt(bx, by) + 0.3, b0 = wall.pos.length / 3;
        wall.pos.push(ax, ha, -ay, bx, hb, -by, ax, ha, -ay, bx, hb, -by); wallE.push(e, e, e, e); wallTop.push(0, 0, 1, 1);
        wall.idx.push(b0, b0 + 1, b0 + 2, b0 + 2, b0 + 1, b0 + 3);
      }
    }
    const common = /* glsl */`
      uniform sampler2D uDens; uniform float uMin;
      in float edge; out float vD;
      float dens() { int e = int(edge + 0.5); return texelFetch(uDens, ivec2(e % ${TEX_W}, e / ${TEX_W}), 0).r; }`;
    const ramp = /* glsl */`
      in float vD; uniform float uNight;
      vec3 ramp(float d) {
        vec3 c0 = vec3(0.184,0.702,0.427), c1 = vec3(0.949,0.765,0.094), c2 = vec3(0.961,0.537,0.122), c3 = vec3(0.898,0.224,0.208), c4 = vec3(0.557,0.071,0.220);
        if (d < 1.0) return c0; if (d < 2.0) return mix(c0, c1, smoothstep(1.0, 1.4, d)); if (d < 3.5) return mix(c1, c2, smoothstep(2.0, 2.5, d));
        if (d < 5.0) return mix(c2, c3, smoothstep(3.5, 4.0, d)); return mix(c3, c4, smoothstep(5.0, 5.4, d));
      }`;
    const mk = (vtx, frag, extra = {}) => new THREE.ShaderMaterial({ transparent: true, depthWrite: false, uniforms: { uDens: { value: this.densTex }, uMin: { value: 0.25 }, uNight: { value: 0 }, uScale: { value: 5 } }, vertexShader: vtx, fragmentShader: frag, ...extra });
    this.bandMat = mk(`${common}
      void main() { vD = dens(); vec3 p = position; if (vD < uMin) p.y -= 1000.0; gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0); }`,
      `${ramp} void main() { gl_FragColor = vec4(ramp(vD) * (1.0 + uNight * 0.35), clamp((vD - 0.2) * 1.6, 0.0, 0.88)); }`);
    this.wallMat = mk(`${common} in float top; out float vTop; uniform float uScale;
      void main() { vD = dens(); vTop = top; vec3 p = position; p.y += top * min(40.0, vD * uScale); if (vD < 0.9) p.y -= 1000.0; gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0); }`,
      `${ramp} in float vTop; void main() { float a = mix(0.9, 0.18, vTop) * smoothstep(0.9, 1.6, vD); gl_FragColor = vec4(ramp(vD) * (1.0 + uNight * 0.6), a); }`, { side: THREE.DoubleSide });
    this.band = this.mesh(band, this.bandMat, { edge: [bandE, 1] }); this.band.renderOrder = 3; this.band.frustumCulled = false; this.scene.add(this.band);
    this.wall = this.mesh(wall, this.wallMat, { edge: [wallE, 1], top: [wallTop, 1] }); this.wall.renderOrder = 4; this.wall.frustumCulled = false; this.scene.add(this.wall);
  }
  setDensity(dens) { this.densData.set(dens.subarray ? dens.subarray(0, this.net.nE) : dens); this.densTex.needsUpdate = true; this.lastDens = dens; }
  setWalls(on) { this.wall.visible = on; }
  // -------------------------------------------------------------- people (one figure = P people)
  buildPeople() {
    const g = new THREE.CapsuleGeometry(0.32, 1.1, 2, 6); g.translate(0, 0.87, 0);
    this.peopleMax = 18000;
    const m = new THREE.InstancedMesh(g, new THREE.MeshLambertMaterial({ color: '#ffffff' }), this.peopleMax);
    const a = m.instanceMatrix.array; for (let i = 0; i < this.peopleMax; i++) { a[i * 16] = a[i * 16 + 5] = a[i * 16 + 10] = a[i * 16 + 15] = 1; }
    m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(this.peopleMax * 3), 3);
    m.count = 0; m.frustumCulled = false; this.people = m; this.scene.add(m);
    this.pColors = [new THREE.Color('#2b4a6b'), new THREE.Color('#b8730c'), new THREE.Color('#c0392b')]; this.pNight = new THREE.Color('#e9eef7');
  }
  setPeople(pos, n) {
    const m = this.people, a = m.instanceMatrix.array, c = m.instanceColor.array; n = Math.min(n, this.peopleMax);
    const s = Math.max(1, Math.min(3.2, this.view.dist / 450));     // a little bigger when far away, so they stay visible
    for (let i = 0; i < n; i++) {
      const x = pos[3 * i], y = pos[3 * i + 1], k = pos[3 * i + 2], o = i * 16;
      a[o] = s; a[o + 5] = s; a[o + 10] = s; a[o + 12] = x; a[o + 13] = this.hAt(x, y) + 0.3; a[o + 14] = -y;
      const col = k === 0 && this.night > 0.5 ? this.pNight : this.pColors[k] || this.pColors[0]; c[3 * i] = col.r; c[3 * i + 1] = col.g; c[3 * i + 2] = col.b;
    }
    m.count = n; m.instanceMatrix.needsUpdate = true; m.instanceColor.needsUpdate = true;
  }
  // -------------------------------------------------------------- labels (HTML)
  buildLabels() {
    this.labels = [];
    const big = new Set(['三原駅', '三原市役所', '小早川氏城跡三原城跡', '三原リージョンプラザ']);
    for (const [name, x, y, cat] of this.city.labels) {
      if (![800, 422, 881, 532, 673].includes(cat)) continue;
      const nm = name === '小早川氏城跡三原城跡' ? '三原城跡' : name === '三原駅' ? 'JR三原駅' : name;
      this.addLabel(nm, x / 10, y / 10, big.has(name) ? 'lbl lbl-big' : 'lbl', 6);
    }
  }
  addLabel(text, x, y, cls = 'lbl', h = 6, group = 'base') {
    const el = document.createElement('div'); el.className = cls; el.textContent = text; this.labelLayer.appendChild(el);
    const L = { el, x, y, h: this.hAt(x, y) + h, group }; this.labels.push(L); return L;
  }
  clearLabels(group) { this.labels = this.labels.filter((l) => { if (l.group === group) { l.el.remove(); return false; } return true; }); }
  // -------------------------------------------------------------- overlays for the scenario and the plan
  clearGroup(name) { const g = this.overlay.getObjectByName(name); if (g) { this.overlay.remove(g); g.traverse((o) => { o.geometry?.dispose(); }); } const n = new THREE.Group(); n.name = name; this.overlay.add(n); return n; }
  edgeRibbons(edges, color, w, lift, opacity = 1, name) {
    const out = { pos: [], idx: [] }; for (const e of edges) this.ribbon(this.net.geom[e], w ? w(e) : this.net.w[e], lift, out);
    const m = this.mesh(out, new THREE.MeshBasicMaterial({ color, transparent: opacity < 1, opacity, depthWrite: opacity >= 1 })); m.renderOrder = 2; if (name) m.name = name; return m;
  }
  showScenario(info) {
    const g = this.clearGroup('scenario'); this.clearLabels('venue');
    const L = info.layers || {};
    if (L.carFree?.length) g.add(this.edgeRibbons(L.carFree, '#ffe9c4', null, 0.16));
    if (L.course?.length) g.add(this.edgeRibbons(L.course, '#f2a65a', (e) => Math.max(2, this.net.w[e] * 0.45), 0.2));
    if (L.fire?.length) g.add(this.edgeRibbons(L.fire, '#bfe3f7', null, 0.18));
    if (L.stalls?.length) g.add(this.stallMeshes(L.stalls));
    for (const v of info.venues) if (v.kind === 'venue') this.addLabel(v.name, v.x, v.y, 'lbl lbl-venue', 14, 'venue');
  }
  stallMeshes(edges) {        // little stalls with striped roofs along the streets (露店)
    const net = this.net, items = [];
    for (const e of edges) {
      const pts = net.geom[e]; if (net.w[e] < 4) continue;
      for (let d = 4; d < net.len[e] - 3; d += 10) { const dir = [0, 0]; const [x, y] = net.pointAt(e, d, dir); const off = net.w[e] / 2 - 1.2; items.push([x - dir[1] * off, y + dir[0] * off, Math.atan2(dir[1], dir[0])]); if (net.w[e] >= 8) items.push([x + dir[1] * off, y - dir[0] * off, Math.atan2(dir[1], dir[0])]); }
    }
    const geo = new THREE.BoxGeometry(2.6, 2.4, 2.0); geo.translate(0, 1.2, 0);
    const m = new THREE.InstancedMesh(geo, new THREE.MeshLambertMaterial({ color: '#ffffff', emissive: '#3a1408' }), items.length);
    const M = new THREE.Matrix4(), Q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0), S = new THREE.Vector3(1, 1, 1);
    items.forEach(([x, y, a], i) => { Q.setFromAxisAngle(up, a); M.compose(new THREE.Vector3(x, this.hAt(x, y) + 0.2, -y), Q, S); m.setMatrixAt(i, M); m.setColorAt(i, new THREE.Color(i % 3 === 0 ? '#e9ddc8' : i % 3 === 1 ? '#d94b3d' : '#f1f0ec')); });
    return m;
  }
  showPlan(plan) {
    const g = this.clearGroup('plan'); const net = this.net; this.clearLabels('guard');
    for (const gd of plan.guards || []) this.addLabel('警備員', gd.x, gd.y, 'lbl lbl-guard', 16, 'guard');
    if (plan.open?.length) g.add(this.edgeRibbons(plan.open, '#cdeed9', null, 0.2));
    // guards: a figure in a high-visibility vest and the area they look after
    for (const gd of plan.guards || []) {
      const h = this.hAt(gd.x, gd.y);
      const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.9, 2.6, 2, 8), new THREE.MeshLambertMaterial({ color: '#c8e63c', emissive: '#3c4a00' })); body.position.set(gd.x, h + 2.2, -gd.y);
      const cap = new THREE.Mesh(new THREE.SphereGeometry(0.75, 12, 8), new THREE.MeshLambertMaterial({ color: '#ffffff' })); cap.position.set(gd.x, h + 4.6, -gd.y);
      const ring = new THREE.Mesh(new THREE.RingGeometry(20, 22, 48), new THREE.MeshBasicMaterial({ color: '#1f5fd1', transparent: true, opacity: 0.55, depthWrite: false })); ring.rotation.x = -Math.PI / 2; ring.position.set(gd.x, h + 0.45, -gd.y);
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.15, 14, 6), new THREE.MeshBasicMaterial({ color: '#1f5fd1' })); pole.position.set(gd.x, h + 7, -gd.y);
      const flag = new THREE.Mesh(new THREE.SphereGeometry(1.6, 16, 10), new THREE.MeshBasicMaterial({ color: '#1f5fd1' })); flag.position.set(gd.x, h + 14.5, -gd.y);
      g.add(body, cap, ring, pole, flag);
    }
    // closures: a striped barrier across the street
    for (const e of plan.closed || []) {
      const dir = [0, 0]; const [x, y] = net.pointAt(e, net.len[e] / 2, dir), h = this.hAt(x, y);
      const bar = new THREE.Mesh(new THREE.BoxGeometry(Math.max(2, net.w[e]), 1.2, 0.6), new THREE.MeshLambertMaterial({ color: '#e0362b' }));
      bar.position.set(x, h + 1, -y); bar.rotation.y = Math.atan2(dir[1], dir[0]) + Math.PI / 2; g.add(bar);
      const stripe = bar.clone(); stripe.material = new THREE.MeshLambertMaterial({ color: '#ffffff' }); stripe.scale.set(1.002, 0.35, 1.05); g.add(stripe);
    }
    // arrows: chevrons that slide along the street in the direction people should walk
    this.chevrons = [];
    const chev = new THREE.Shape([new THREE.Vector2(-1.4, -1.6), new THREE.Vector2(0, 0.2), new THREE.Vector2(1.4, -1.6), new THREE.Vector2(1.4, -0.6), new THREE.Vector2(0, 1.4), new THREE.Vector2(-1.4, -0.6)]);
    const cg = new THREE.ShapeGeometry(chev); cg.rotateX(-Math.PI / 2);
    for (const [e, dir] of plan.arrows || []) {
      const n = Math.max(1, Math.floor(net.len[e] / 9));
      for (let k = 0; k < n; k++) { const m = new THREE.Mesh(cg, new THREE.MeshBasicMaterial({ color: '#1f5fd1', transparent: true, opacity: 0.95, depthWrite: false })); m.renderOrder = 5; g.add(m); this.chevrons.push({ m, e, dir, k, n }); }
    }
  }
  showCounts(counts, simCounts, on) {
    const g = this.clearGroup('counts'); this.clearLabels('count'); if (!on) return;
    for (let i = 0; i < counts.length; i++) {
      const c = counts[i], real = c.holiday[6], h = this.hAt(c.x, c.y), height = real / 40;
      const col = new THREE.Mesh(new THREE.CylinderGeometry(2.2, 2.2, height, 16), new THREE.MeshLambertMaterial({ color: '#0f8a80', transparent: true, opacity: 0.85 })); col.position.set(c.x, h + height / 2, -c.y); g.add(col);
      if (simCounts) { const sh = simCounts[i] / 40; const s = new THREE.Mesh(new THREE.CylinderGeometry(1.3, 1.3, Math.max(0.2, sh), 12), new THREE.MeshLambertMaterial({ color: '#f5891f' })); s.position.set(c.x + 4.5, h + sh / 2, -c.y); g.add(s); }
      this.addLabel(`${'①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯'[i]} ${real.toLocaleString()}人`, c.x, c.y, 'lbl lbl-count', height + 6, 'count');
    }
  }
  showPop(pop250, on) {
    const g = this.clearGroup('pop'); if (!on) return;
    for (const [, x0, y0, x1, y1, pop, o65] of pop250) {
      const h = pop / 6, share = o65 / Math.max(1, pop), c = new THREE.Color('#e8e4f7').lerp(new THREE.Color('#5b2a86'), Math.min(1, Math.max(0, (share - 0.2) / 0.25)));
      const m = new THREE.Mesh(new THREE.BoxGeometry((x1 - x0) / 10 - 12, h, (y1 - y0) / 10 - 12), new THREE.MeshLambertMaterial({ color: c, transparent: true, opacity: 0.55, depthWrite: false }));
      m.position.set((x0 + x1) / 20, this.hAt((x0 + x1) / 20, (y0 + y1) / 20) + h / 2, -(y0 + y1) / 20); m.renderOrder = 6; g.add(m);
    }
  }
  showFlow(flow1km, key, on) {
    const g = this.clearGroup('flow'); this.clearLabels('flow'); if (!on) return;
    for (const [mesh, x0, y0, x1, y1, v] of flow1km) {
      const pop = v[key] || 0; if (!pop) continue; const h = pop / 25;
      const m = new THREE.Mesh(new THREE.BoxGeometry((x1 - x0) / 10 - 30, h, (y1 - y0) / 10 - 30), new THREE.MeshLambertMaterial({ color: '#2f6fd6', transparent: true, opacity: 0.22, depthWrite: false }));
      m.position.set((x0 + x1) / 20, h / 2, -(y0 + y1) / 20); m.renderOrder = 6; g.add(m);
      this.addLabel(`${pop.toLocaleString()}人`, (x0 + x1) / 20, (y0 + y1) / 20, 'lbl lbl-flow', h + 10, 'flow');
    }
  }
  showImported(points, on) {
    const g = this.clearGroup('import'); this.clearLabels('import'); if (!on) return;
    const max = Math.max(1, ...points.map((p) => p.count));
    for (const p of points) {
      const h = 10 + 140 * p.count / max, b = this.hAt(p.x, p.y);
      const m = new THREE.Mesh(new THREE.CylinderGeometry(2.4, 2.4, h, 16), new THREE.MeshLambertMaterial({ color: '#7a3fd1', transparent: true, opacity: 0.85 })); m.position.set(p.x, b + h / 2, -p.y); g.add(m);
      this.addLabel(`${p.name} ${p.count.toLocaleString()}人`, p.x, p.y, 'lbl lbl-count', h + 6, 'import');
    }
  }
  // -------------------------------------------------------------- fireworks (only shown during the fireworks)
  buildFireworks() {
    const N = 4000, g = new THREE.BufferGeometry(), pos = new Float32Array(N * 3), col = new Float32Array(N * 3);
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    const pts = new THREE.Points(g, new THREE.PointsMaterial({ size: 3.2, vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: true }));
    pts.frustumCulled = false; this.scene.add(pts);
    return { N, pts, pos, col, vel: new Float32Array(N * 3), life: new Float32Array(N), next: 0, on: false, timer: 0 };
  }
  stepFireworks(dt, on, at = [120, -620]) {
    const f = this.fx; f.pts.visible = on || f.life.some((l) => l > 0); if (!f.pts.visible) return;
    if (on) { f.timer -= dt; if (f.timer <= 0) { f.timer = 0.35 + Math.random() * 0.6; this.burst(at[0] + (Math.random() - 0.5) * 260, at[1] + (Math.random() - 0.5) * 120, 160 + Math.random() * 90); } }
    for (let i = 0; i < f.N; i++) { if (f.life[i] <= 0) continue; f.life[i] -= dt; const o = 3 * i; f.vel[o + 1] -= 9.8 * dt * 0.35; for (let k = 0; k < 3; k++) { f.vel[o + k] *= 0.985; f.pos[o + k] += f.vel[o + k] * dt; } const a = Math.max(0, f.life[i] / 2.2); f.col[o] = f.base?.[o] * a; f.col[o + 1] = f.base?.[o + 1] * a; f.col[o + 2] = f.base?.[o + 2] * a; if (f.life[i] <= 0) f.pos[o + 1] = -9999; }
    f.pts.geometry.attributes.position.needsUpdate = true; f.pts.geometry.attributes.color.needsUpdate = true;
  }
  burst(x, y, h) {
    const f = this.fx; f.base ||= new Float32Array(f.N * 3); const c = new THREE.Color().setHSL(Math.random(), 0.85, 0.62); const n = 220, sp = 38 + Math.random() * 20;
    for (let k = 0; k < n; k++) {
      const i = f.next; f.next = (f.next + 1) % f.N; const o = 3 * i; const u = Math.random() * 2 - 1, th = Math.random() * Math.PI * 2, r = Math.sqrt(1 - u * u);
      f.pos[o] = x; f.pos[o + 1] = h; f.pos[o + 2] = -y; f.vel[o] = r * Math.cos(th) * sp; f.vel[o + 1] = u * sp; f.vel[o + 2] = r * Math.sin(th) * sp; f.life[i] = 1.6 + Math.random() * 0.8;
      f.base[o] = c.r * 1.6; f.base[o + 1] = c.g * 1.6; f.base[o + 2] = c.b * 1.6;
    }
  }
  // -------------------------------------------------------------- time of day
  setTime(t, season = '8月') {
    const h = t / 3600, [rise, set] = season === '2月' ? [6.9, 17.6] : season === '11月' ? [6.4, 17.0] : [5.4, 19.1];
    const day = Math.max(0, Math.min(1, Math.min((h - rise + 0.4) / 0.9, (set + 0.5 - h) / 0.9)));
    const dusk = Math.max(0, 1 - Math.abs(h - set) / 0.8);
    const sky = new THREE.Color('#22324e').lerp(new THREE.Color('#e9eef3'), day).lerp(new THREE.Color('#f4c9a0'), dusk * 0.45);
    this.scene.background = sky; this.scene.fog.color.copy(sky);
    this.hemi.intensity = 1.05 + day * 0.6; this.sun.intensity = 0.35 + day * 1.3;
    this.hemi.color.set(day > 0.5 ? '#ffffff' : '#b9c6e6');
    const ang = Math.PI * Math.max(0, Math.min(1, (h - rise) / (set - rise)));
    this.sun.position.set(-Math.cos(ang) * 900, 250 + Math.sin(ang) * 900, 300);
    this.sun.color.set(dusk > 0.3 ? '#ffc58f' : '#fff4e0');
    this.night = 1 - day; this.bandMat.uniforms.uNight.value = this.night; this.wallMat.uniforms.uNight.value = this.night;
  }
  // -------------------------------------------------------------- camera (game-like: pan, turn, tilt, zoom)
  resize() { const w = innerWidth, h = innerHeight; this.renderer.setSize(w, h, false); this.camera.aspect = w / h; this.camera.updateProjectionMatrix(); }
  applyView() {
    const v = this.view, c = this.camera, cp = Math.cos(v.pitch), sp = Math.sin(v.pitch);
    const ty = this.hAt(v.tx, -v.tz);
    c.position.set(v.tx + Math.sin(v.yaw) * cp * v.dist, ty + sp * v.dist, v.tz + Math.cos(v.yaw) * cp * v.dist);
    c.lookAt(v.tx, ty, v.tz); c.near = Math.max(1, v.dist / 300); c.far = Math.max(9000, v.dist * 6); c.updateProjectionMatrix();
  }
  // critically damped follow of the goal view (ω = 9 /s)
  updateView(dt) {
    const k = 1 - Math.exp(-9 * dt); for (const key of ['tx', 'tz', 'dist', 'pitch']) this.view[key] += (this.goal[key] - this.view[key]) * k;
    let dy = this.goal.yaw - this.view.yaw; this.view.yaw += dy * k; this.applyView();
  }
  pickGround(cx, cy) {
    const rect = this.renderer.domElement.getBoundingClientRect(), ndc = new THREE.Vector2((cx - rect.left) / rect.width * 2 - 1, -((cy - rect.top) / rect.height) * 2 + 1);
    const ray = new THREE.Raycaster(); ray.setFromCamera(ndc, this.camera);
    let y0 = this.hAt(this.view.tx, -this.view.tz) + 0.5; const o = ray.ray.origin, d = ray.ray.direction; if (Math.abs(d.y) < 1e-4) return null;
    let p = null; for (let it = 0; it < 3; it++) { const t = (y0 - o.y) / d.y; if (t < 0) return null; p = o.clone().addScaledVector(d, t); y0 = this.hAt(p.x, -p.z) + 0.5; }
    return { x: p.x, y: -p.z };
  }
  flyTo(x, y, dist = 320, pitch = 0.85) { Object.assign(this.goal, { tx: x, tz: -y, dist, pitch }); }
  project(x, h, y) { const v = new THREE.Vector3(x, h, -y).project(this.camera); return { x: (v.x + 1) / 2 * innerWidth, y: (1 - v.y) / 2 * innerHeight, behind: v.z > 1 }; }
  render() {
    const dt = Math.min(0.05, this.clock.getDelta()); this.updateView(dt); this.dtLast = dt;
    // chevrons slide along their street
    const now = performance.now() / 1000;
    if (this.chevrons) for (const c of this.chevrons) {
      const L = this.net.len[c.e], f = ((c.k + now * 0.45) % c.n) / c.n, d = c.dir > 0 ? f * L : (1 - f) * L, dir = [0, 0];
      const [x, y] = this.net.pointAt(c.e, d, dir); c.m.position.set(x, this.hAt(x, y) + 0.6, -y); c.m.rotation.y = Math.atan2(dir[1] * c.dir, dir[0] * c.dir) - Math.PI / 2;
      const s = Math.max(1, Math.min(4, this.view.dist / 300)); c.m.scale.setScalar(s);
    }
    this.renderer.render(this.scene, this.camera);
    // labels
    const far = this.view.dist;
    for (const L of this.labels) {
      const p = this.project(L.x, L.h, L.y); const d = Math.hypot(L.x - this.view.tx, -L.y - this.view.tz);
      const show = !p.behind && p.x > -100 && p.x < innerWidth + 100 && p.y > -40 && p.y < innerHeight + 40 && (L.el.classList.contains('lbl-big') || L.group !== 'base' || d < far * 0.9);
      L.el.style.display = show ? '' : 'none'; if (show) L.el.style.transform = `translate(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px) translate(-50%, -100%)`;
    }
  }
}
