"""Download GSI aerial photos (全国最新写真（シームレス）) and stitch two images for the app:
   photo.jpg      z17 (~1 m/px) for the whole area
   photo-core.jpg z18 (~0.5 m/px) for the festival core around the station
Writes web/data/mihara/photo.json with each image's rectangle in local metres (x east, y north from the origin).
Usage: python3 tools/fetch-photo.py   (needs curl; tiles are cached in raw/photo/)
出典：国土地理院（全国最新写真（シームレス））を加工して作成"""
import json, math, os, subprocess, concurrent.futures as cf
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LAT0, LON0 = 34.40054, 133.08317            # origin: JR三原駅 (same as tools/build-city.mjs)
MX, MY = math.cos(math.radians(LAT0)) * 111320, 110574
AREA = dict(W=133.066, E=133.100, S=34.385, N=34.410)
CORE = dict(W=LON0 + -700 / MX, E=LON0 + 520 / MX, S=LAT0 + -720 / MY, N=LAT0 + 420 / MY)

def tile(lon, lat, z):
    n = 2 ** z; r = math.radians(lat)
    return (lon + 180) / 360 * n, (1 - math.log(math.tan(r) + 1 / math.cos(r)) / math.pi) / 2 * n
def lonlat(tx, ty, z):
    n = 2 ** z; return tx / n * 360 - 180, math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * ty / n))))

SEAM = None   # the joint between two photo flights, found on the whole-area photo, in local metres: (x, y, transform)
def flatten(img, rect, z):
    """GSI's seamless photo joins flights from different years. Around Mihara station the east/harbour part is a
    darker, more saturated flight than the west. Find that joint on the whole-area photo (largest step in the
    column means, then in the row means east of it), and bring the east part's colours to the west part's mean
    and spread per channel, with a soft 30 m blend across the joint."""
    global SEAM
    import numpy as np
    a = np.asarray(img).astype(np.float32); H, W, _ = a.shape
    x0, y0, x1, y1 = rect; mx = (x1 - x0) / W; my = (y1 - y0) / H
    if SEAM is None:
        lum = a.mean(2); w = 40
        col = lum[: int(H * 0.85)].mean(0); cs = np.convolve(col, np.ones(w) / w, 'same')
        xs = range(int(W * 0.2), int(W * 0.8)); sx = max(xs, key=lambda x: abs(cs[min(W - 1, x + w)] - cs[max(0, x - w)]))
        sx = max(range(sx - w, sx + w), key=lambda x: abs(col[x + 1] - col[x]))          # refine to the exact column
        sx += 1
        # the joint's southern edge: where the east-minus-west difference changes (the sea and the beach change both sides)
        dr = lum[:, sx + 20:].mean(1) - lum[:, : sx - 20].mean(1); ds = np.convolve(dr, np.ones(w) / w, 'same')
        ys = range(int(H * 0.5), H - w - 1); sy = max(ys, key=lambda y: abs(ds[y + w] - ds[y - w]))
        sy = max(range(sy - w, min(H - 1, sy + w)), key=lambda y: abs(dr[y + 1] - dr[y])) + 1
        band = int(150 / mx)                                      # compare like with like: 150 m strips on both sides
        L = a[: sy - 30, max(0, sx - band): sx - 20].reshape(-1, 3)
        SEAM = (x0 + sx * mx, y1 - sy * my, L.mean(0), L.std(0))   # joint position and the target colours (west strip)
        print('seam at local x', round(SEAM[0]), 'y', round(SEAM[1]))
    sxm, sym, mT, sT = SEAM
    # this image's own joint column, searched within 60 m of the whole-area one (tile sets of other zooms differ)
    lum = a.mean(2); rows = slice(0, int(min(H, max(1, (y1 - sym) / my - 5))))
    col = lum[rows].mean(0); c0 = int(round((sxm - x0) / mx)); span = int(60 / mx)
    cand = [x for x in range(max(1, c0 - span), min(W - 2, c0 + span))]
    if cand:
        cs = np.convolve(col, np.ones(9) / 9, 'same')
        best = max(cand, key=lambda x: abs(cs[min(W - 1, x + 6)] - cs[max(0, x - 6)]))
        best = max(range(max(1, best - 6), min(W - 2, best + 6)), key=lambda x: abs(col[x + 1] - col[x])) + 1
        sxm = x0 + best * mx
    X = x0 + (np.arange(W) + 0.5) * mx; Y = y1 - (np.arange(H) + 0.5) * my
    # The joint is a sharp step (2-3 px) but not exactly along a pixel column or row: it runs slightly slanted
    # (about 20 px over the z18 image). Find the step in blocks of 64 rows (columns) and fit a straight line,
    # then switch from one colour correction to the other on that line. (Switching on a pixel column instead
    # leaves a dark band on one side of the line and a bright one on the other.)
    def line_fit(prof_of, n, c0, span, first=0, signed=True):
        pts = []
        for s0 in range(first, n - 64, 64):
            prof = np.convolve(prof_of(s0, s0 + 64, c0 - span, c0 + span), np.ones(3) / 3, 'valid')
            # across the column joint the east flight is the darker one; over the sea at the south edge either can be
            g = np.diff(prof) if signed else -np.abs(np.diff(prof)); k = int(np.argmin(g))
            if g[k] < -6: pts.append((s0 + 32, c0 - span + k + 2))
        if len(pts) < 4: return None
        P = np.array(pts, float); keep = np.ones(len(P), bool)
        for _ in range(4):                                     # least squares, dropping blocks where a street edge won
            A = np.c_[P[keep, 0], np.ones(keep.sum())]; a, b = np.linalg.lstsq(A, P[keep, 1], rcond=None)[0]
            res = np.abs(P[:, 0] * a + b - P[:, 1]); keep = res < max(2.5, np.median(res[keep]) * 2.5)
        return a, b
    cx = int(round((sxm - x0) / mx)); cy = int(round((y1 - sym) / my)); span = int(round(25 / mx))
    rows_n = int(min(H, max(64, cy)))
    lx = line_fit(lambda r0, r1, c0, c1: lum[r0:r1, max(0, c0):c1].mean(0), rows_n, cx, span) if span < cx < W - span else None
    colx = (np.arange(H) * lx[0] + lx[1]) if lx else np.full(H, float(cx))       # joint column for every row
    ly = line_fit(lambda c0_, c1_, r0, r1: lum[max(0, r0):r1, c0_:c1_].mean(1), W, cy, span, first=cx + 16, signed=False) if span < cy < H - span else None
    rowy = (np.arange(W) * ly[0] + ly[1]) if ly else np.full(W, float(cy))        # joint row for every column
    print('  joint line: column', 'fit' if lx else 'straight', round(colx[0], 1), '->', round(colx[min(H, rows_n) - 1], 1), '; row', 'fit' if ly else 'straight')
    C = np.arange(W)[None, :]; R = np.arange(H)[:, None]
    fx = np.clip(C - colx[:, None] + 0.5, 0, 1); fy = np.clip(rowy[None, :] - R + 0.5, 0, 1)
    mask = fx * fy                                         # 1 inside the east/harbour flight (east of the column line, north of the row line)
    # each image measures its own colours in 150 m strips either side of the joint (z17 and z18 can differ)
    dj = np.abs(C - colx[:, None]) * mx                    # metres from the joint line
    near = (dj < 150) & (dj > 8) & (Y > sym + 30)[:, None]
    west = a[near & (mask < 0.01)]; east_px = a[near & (mask > 0.99)]
    def to_target(px, part):
        if len(part) < 1000: return px
        m, sd = part.mean(0), part.std(0); return (px - m) / np.maximum(sd, 1) * sT + mT
    w_out, e_out = to_target(a, west), to_target(a, east_px)
    out = w_out * (1 - mask[..., None]) + e_out * mask[..., None]
    # the step itself (the 2-3 px where the source tiles mix both flights): fill from 3 px either side
    r = 3; rr = np.arange(H)
    for i in range(-r + 1, r):
        t = (i + r) / (2 * r); c = np.round(colx).astype(int)
        ok = (c - r >= 0) & (c + r < W) & (rr < rows_n)
        out[rr[ok], c[ok] + i] = out[rr[ok], c[ok] - r] * (1 - t) + out[rr[ok], c[ok] + r] * t
    if ly:
        cc = np.arange(W); y = np.round(rowy).astype(int); ok = (y - r >= 0) & (y + r < H) & (cc >= cx)
        for i in range(-r + 1, r):
            t = (i + r) / (2 * r); out[y[ok] + i, cc[ok]] = out[y[ok] - r, cc[ok]] * (1 - t) + out[y[ok] + r, cc[ok]] * t
    return Image.fromarray(np.clip(out, 0, 255).astype(np.uint8))

def fetch(z, x, y):
    out = os.path.join(ROOT, 'raw/photo', f'{z}_{x}_{y}.jpg')
    if not os.path.exists(out) or os.path.getsize(out) < 100:
        subprocess.run(['curl', '-sSf', '-m', '60', '--retry', '3', '-o', out, f'https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/{z}/{x}/{y}.jpg'], check=False)
    return out

def build(area, z, name, quality):
    fx0, fy0 = tile(area['W'], area['N'], z); fx1, fy1 = tile(area['E'], area['S'], z)
    xs, ys = range(int(fx0), int(fx1) + 1), range(int(fy0), int(fy1) + 1)
    with cf.ThreadPoolExecutor(6) as ex: files = {(x, y): f for (x, y), f in zip([(x, y) for x in xs for y in ys], ex.map(lambda p: fetch(z, *p), [(x, y) for x in xs for y in ys]))}
    img = Image.new('RGB', (len(xs) * 256, len(ys) * 256), (200, 205, 200))
    for (x, y), f in files.items():
        try: img.paste(Image.open(f).convert('RGB'), ((x - xs[0]) * 256, (y - ys[0]) * 256))
        except Exception: pass
    # crop to the wanted area in pixels of this mosaic
    px0, py0 = int((fx0 - xs[0]) * 256), int((fy0 - ys[0]) * 256); px1, py1 = int(math.ceil((fx1 - xs[0]) * 256)), int(math.ceil((fy1 - ys[0]) * 256))
    img = img.crop((px0, py0, px1, py1))
    lon0, lat1 = lonlat(xs[0] + px0 / 256, ys[0] + py0 / 256, z); lon1, lat0 = lonlat(xs[0] + px1 / 256, ys[0] + py1 / 256, z)
    rect = [(lon0 - LON0) * MX, (lat0 - LAT0) * MY, (lon1 - LON0) * MX, (lat1 - LAT0) * MY]   # x0, y0 (south), x1, y1 (north)
    img = flatten(img, rect, z)
    img.save(os.path.join(ROOT, 'web/data/mihara', name), quality=quality, optimize=True, progressive=True)
    print(name, img.size, 'tiles', len(files), 'rect', [round(v, 1) for v in rect])
    return {'file': name, 'rect': [round(v, 2) for v in rect], 'size': img.size}

os.makedirs(os.path.join(ROOT, 'raw/photo'), exist_ok=True)
meta = {'source': '国土地理院 全国最新写真（シームレス）', 'url': 'https://maps.gsi.go.jp/development/ichiran.html#seamlessphoto',
        'base': build(AREA, 17, 'photo.jpg', 80), 'core': build(CORE, 18, 'photo-core.jpg', 78)}
json.dump(meta, open(os.path.join(ROOT, 'web/data/mihara/photo.json'), 'w'), ensure_ascii=False, indent=1)
