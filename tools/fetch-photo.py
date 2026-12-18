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
    img.save(os.path.join(ROOT, 'web/data/mihara', name), quality=quality, optimize=True, progressive=True)
    print(name, img.size, 'tiles', len(files), 'rect', [round(v, 1) for v in rect])
    return {'file': name, 'rect': [round(v, 2) for v in rect], 'size': img.size}

os.makedirs(os.path.join(ROOT, 'raw/photo'), exist_ok=True)
meta = {'source': '国土地理院 全国最新写真（シームレス）', 'url': 'https://maps.gsi.go.jp/development/ichiran.html#seamlessphoto',
        'base': build(AREA, 17, 'photo.jpg', 80), 'core': build(CORE, 18, 'photo-core.jpg', 78)}
json.dump(meta, open(os.path.join(ROOT, 'web/data/mihara/photo.json'), 'w'), ensure_ascii=False, indent=1)
