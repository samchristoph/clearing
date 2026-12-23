/* Fog engine: a sparse one-bit world map plus the code that draws it as map tiles.
   The world is a Web Mercator grid of 2^22 x 2^22 cells (about 9.5 m each at the equator),
   split into blocks of 64 x 64 cells. Only blocks with a cleared cell are stored. */
'use strict';
const N = 1 << 22, CELL = 40075016.686 / N, RAD = Math.PI / 180;
const POP = new Uint8Array(256); for (let i = 1; i < 256; i++) POP[i] = POP[i >> 1] + (i & 1);

const lngX = lng => (lng + 180) / 360 * N;
const latY = lat => { const s = Math.sin(Math.max(-85, Math.min(85, lat)) * RAD); return (.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * N; };
const xLng = x => x / N * 360 - 180;
const yLat = y => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / N))) / RAD;
const cosAt = y => 1 / Math.cosh(Math.PI * (1 - 2 * y / N));
const cellKm2 = by => { const m = CELL * cosAt(by * 64 + 32); return m * m / 1e6; };
function hav(a, b, c, d) { const p = Math.sin((d - b) * RAD / 2), q = Math.sin((c - a) * RAD / 2); return 12742017.6 * Math.asin(Math.min(1, Math.sqrt(p * p + Math.cos(b * RAD) * Math.cos(d * RAD) * q * q))); }

class Fog {
  constructor() { this.blocks = new Map(); this.sup = new Map(); this.km2 = 0; this.dirty = new Set(); }
  clear() { this.blocks.clear(); this.sup.clear(); this.km2 = 0; this.dirty.clear(); }
  put(key, d, c) {
    let n = 0; for (let i = 0; i < 512; i++) n += POP[d[i]];
    const old = this.blocks.get(key), by = Math.floor(key / 65536);
    if (old) this.km2 -= old.n * cellKm2(by);
    if (!n) { if (old) this.drop(key); return; }
    this.blocks.set(key, { d, n, c }); this.link(key); this.km2 += n * cellKm2(by);
  }
  link(key) { const bx = key % 65536, by = (key - bx) / 65536, s = (bx >> 6) + (by >> 6) * 1024; let q = this.sup.get(s); if (!q) this.sup.set(s, q = new Set()); q.add(key); }
  drop(key) { this.blocks.delete(key); const bx = key % 65536, by = (key - bx) / 65536, s = (bx >> 6) + (by >> 6) * 1024, q = this.sup.get(s); if (q) { q.delete(key); if (!q.size) this.sup.delete(s); } }
  has(x, y) { const b = this.blocks.get((x >> 6) + (y >> 6) * 65536); return !!b && !!(b.d[(y & 63) * 8 + ((x & 63) >> 3)] & (128 >> (x & 7))); }

  /* Set or clear a disc, one block at a time. `keep` receives a copy of each block before its first change. */
  disc(cx, cy, R, erase, keep) {
    R = Math.max(R, .8); const R2 = R * R;
    for (let by = Math.max(0, Math.floor((cy - R) / 64)); by <= Math.min(65535, Math.floor((cy + R) / 64)); by++) {
      const y0 = by * 64, area = cellKm2(by), fy = Math.max(Math.abs(y0 + .5 - cy), Math.abs(y0 + 63.5 - cy));
      for (let bw = Math.floor((cx - R) / 64); bw <= Math.floor((cx + R) / 64); bw++) {
        const key = (bw + 65536) % 65536 + by * 65536; let b = this.blocks.get(key);
        if (b ? !erase && b.n === 4096 : erase) continue;
        const x0 = bw * 64, fx = Math.max(Math.abs(x0 + .5 - cx), Math.abs(x0 + 63.5 - cx)), full = fx * fx + fy * fy <= R2;
        const d = b ? b.d : new Uint8Array(512); let ch = 0, copy = null; if (b && keep && !keep.has(key)) copy = d.slice();
        if (full) { ch = erase ? -b.n : 4096 - (b ? b.n : 0); d.fill(erase ? 0 : 255); }
        else for (let j = 0; j < 64; j++) {
          const dy = y0 + j + .5 - cy, q = R2 - dy * dy; if (q < 0) continue; const w = Math.sqrt(q);
          const l = Math.max(0, Math.ceil(cx - w - .5) - x0), r = Math.min(63, Math.floor(cx + w - .5) - x0); if (r < l) continue;
          for (let i = l >> 3; i <= r >> 3; i++) {
            let m = 255; if (i === l >> 3) m &= 255 >> (l & 7); if (i === r >> 3) m &= 255 << (7 - (r & 7)) & 255;
            const o = d[j * 8 + i], v = erase ? o & ~m : o | m; if (v !== o) { d[j * 8 + i] = v; ch += POP[v] - POP[o]; }
          }
        }
        if (!ch) continue;
        if (keep && !keep.has(key)) keep.set(key, copy);
        if (!b) { this.blocks.set(key, b = { d, n: 0, c: undefined }); this.link(key); }
        b.n += ch; this.km2 += ch * area; this.dirty.add(key); if (!b.n) this.drop(key);
      }
    }
  }
  /* s is a flat list lng, lat, time, lng, lat, time ... ; from/to are vertex numbers. */
  stroke(s, rM, erase, keep, from = 0, to = s.length / 3 - 1) {
    if (to < 0) return;
    let x = lngX(s[from * 3]), y = latY(s[from * 3 + 1]);
    this.disc(x, y, rM / (CELL * cosAt(y)), erase, keep);
    for (let i = from + 1; i <= to; i++) {
      let u = lngX(s[i * 3]), v = latY(s[i * 3 + 1]);
      if (u - x > N / 2) u -= N; else if (x - u > N / 2) u += N;
      const L = Math.hypot(u - x, v - y), R = Math.max(.8, rM / (CELL * cosAt((y + v) / 2))), k = Math.ceil(L / Math.max(.7, R * .5));
      for (let j = 1; j <= k; j++) { const t = j / k, py = y + (v - y) * t; let px = x + (u - x) * t; px = (px % N + N) % N; this.disc(px, py, rM / (CELL * cosAt(py)), erase, keep); }
      x = (u % N + N) % N; y = v;
    }
  }
  merge(keys, data, keep) {
    keys.forEach((key, i) => {
      const b = this.blocks.get(key), d = b ? b.d.slice() : new Uint8Array(512), o = i * 512;
      if (keep && !keep.has(key)) keep.set(key, b ? b.d.slice() : null);
      for (let j = 0; j < 512; j++) d[j] |= data[o + j];
      this.put(key, d, b?.c); this.dirty.add(key);
    });
  }
  restore(keep) { for (const [key, d] of keep) { if (d) this.put(key, d, this.blocks.get(key)?.c); else if (this.blocks.has(key)) { const b = this.blocks.get(key); this.km2 -= b.n * cellKm2(Math.floor(key / 65536)); this.drop(key); } this.dirty.add(key); } }
  apply(op, keep) { if (op.keys) this.merge(op.keys, op.data, keep); for (const p of op.parts || []) this.stroke(p.s, p.r, p.e, keep); }
}

/* ---------- drawing ---------- */
const NOISE = (() => {
  const S = 1024, out = new Float32Array(S * S); let seed = 7;
  const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  for (let o = 0, cells = 6, amp = .5; o < 5; o++, cells *= 2, amp *= .52) {
    const g = new Float32Array(cells * cells); for (let i = 0; i < g.length; i++) g[i] = rnd();
    const ix = new Int32Array(S), jx = new Int32Array(S), fx = new Float32Array(S);
    for (let x = 0; x < S; x++) { const u = x * cells / S, i = Math.floor(u), f = u - i; ix[x] = i; jx[x] = (i + 1) % cells; fx[x] = f * f * (3 - 2 * f); }
    for (let y = 0; y < S; y++) { const a = ix[y] * cells, b = jx[y] * cells, t = fx[y]; for (let x = 0; x < S; x++) { const p = g[a + ix[x]] + (g[a + jx[x]] - g[a + ix[x]]) * fx[x], q = g[b + ix[x]] + (g[b + jx[x]] - g[b + ix[x]]) * fx[x]; out[y * S + x] += (p + (q - p) * t) * amp; } }
  }
  const u8 = new Uint8Array(S * S); for (let i = 0; i < out.length; i++) u8[i] = Math.max(0, Math.min(255, (out[i] - .28) / .44 * 255)); return u8;
})();

function box(src, W, r) { // one box blur pass in each direction
  const t = new Uint8Array(W * W), out = new Uint8Array(W * W), d = 2 * r + 1;
  for (let y = 0; y < W; y++) { let s = 0, o = y * W; for (let x = 0; x < r; x++) s += src[o + x]; for (let x = 0; x < W; x++) { if (x + r < W) s += src[o + x + r]; if (x - r - 1 >= 0) s -= src[o + x - r - 1]; t[o + x] = s / d; } }
  for (let x = 0; x < W; x++) { let s = 0; for (let y = 0; y < r; y++) s += t[y * W + x]; for (let y = 0; y < W; y++) { if (y + r < W) s += t[(y + r) * W + x]; if (y - r - 1 >= 0) s -= t[(y - r - 1) * W + x]; out[y * W + x] = s / d; } }
  return out;
}

const PAD = 8, TW = 256 + PAD * 2;
function fogMask(f, z, x, y) { // null when the whole tile is fogged
  const m = new Uint8Array(TW * TW), X0 = x * 256 - PAD, Y0 = y * 256 - PAD; let any = false;
  if (z <= 8) {
    const k = 8 - z, side = 1 << (10 - z), sx = x * side, sy = y * side;
    const add = set => { for (const key of set) { const bx = key % 65536, by = (key - bx) / 65536, px = (bx >> k) - X0, py = (by >> k) - Y0; if (px >= 0 && py >= 0 && px < TW && py < TW) { m[py * TW + px] = 255; any = true; } } };
    if ((side + 2) * (side + 2) > f.sup.size) for (const [s, set] of f.sup) { const a = s % 1024, b = (s - a) / 1024; if (a >= sx - 2 && a <= sx + side + 1 && b >= sy - 2 && b <= sy + side + 1) add(set); }
    else for (let b = sy - 1; b <= sy + side; b++) for (let a = sx - 1; a <= sx + side; a++) { const set = f.sup.get(a + b * 1024); if (set) add(set); }
  } else {
    const sh = 14 - z, k = sh < 0 ? 1 << -sh : 1, c = p => sh >= 0 ? p << sh : p >> -sh;
    const bx0 = c(X0) >> 6, bx1 = c(X0 + TW - 1) >> 6, by0 = c(Y0) >> 6, by1 = c(Y0 + TW - 1) >> 6;
    for (let by = by0; by <= by1; by++) for (let bx = bx0; bx <= bx1; bx++) {
      const b = f.blocks.get(bx + by * 65536); if (!b) continue; any = true;
      for (let i = 0; i < 512; i++) {
        const v = b.d[i]; if (!v) continue; const cy = by * 64 + (i >> 3), cx = bx * 64 + (i & 7) * 8;
        if (sh >= 0) { const py = (cy >> sh) - Y0; if (py < 0 || py >= TW) continue; for (let j = 0; j < 8; j++) if (v & (128 >> j)) { const px = ((cx + j) >> sh) - X0; if (px >= 0 && px < TW) m[py * TW + px] = 255; } }
        else for (let j = 0; j < 8; j++) if (v & (128 >> j)) { const qx = (cx + j) * k - X0, qy = cy * k - Y0; for (let u = Math.max(0, qy); u < Math.min(TW, qy + k); u++) for (let w = Math.max(0, qx); w < Math.min(TW, qx + k); w++) m[u * TW + w] = 255; }
      }
    }
  }
  if (!any) return null;
  const r = z >= 16 ? 3 : z === 15 ? 2 : 1; return box(box(m, TW, r), TW, r);
}

function fogTile(f, z, x, y, look) {
  const m = fogMask(f, z, x, y), im = new ImageData(256, 256), d = im.data, [R, G, B] = look.fog, [r, g, b] = look.shade, [er, eg, eb] = look.rim, den = look.density * 255;
  const nx = (x & 3) * 256, ny = (y & 3) * 256, gain = z <= 8 ? 5 : z <= 12 ? 3 : 0;
  for (let j = 0, o = 0; j < 256; j++) for (let i = 0; i < 256; i++, o += 4) {
    let v = m ? m[(j + PAD) * TW + i + PAD] / 255 : 0;
    if (v) v = gain ? Math.min(1, v * gain) : Math.max(0, Math.min(1, (v - .12) / .6));
    v = v * v * (3 - 2 * v);
    const n = NOISE[(ny + j) * 1024 + nx + i] / 255, e = v > 0 && v < 1 ? Math.min(1, 3.2 * v * (1 - v)) * .8 : 0;
    let p = r + (R - r) * n, q = g + (G - g) * n, s = b + (B - b) * n;
    d[o] = p + (er - p) * e; d[o + 1] = q + (eg - q) * e; d[o + 2] = s + (eb - s) * e;
    d[o + 3] = den * (1 - v) * (.93 + .07 * n);
  }
  return createImageBitmap(im);
}

/* ---------- countries ---------- */
class Atlas {
  constructor(world, cities) {
    this.f = world.features; this.cities = cities;
    this.p = this.f.map(f => { const g = f.geometry, a = g.type === 'Polygon' ? [g.coordinates] : g.coordinates; return a.map(rings => { let w = 180, s = 90, e = -180, n = -90; for (const [x, y] of rings[0]) { if (x < w) w = x; if (x > e) e = x; if (y < s) s = y; if (y > n) n = y; } return { rings, w, s, e, n }; }); });
  }
  at(lng, lat) {
    for (let i = 0; i < this.p.length; i++) for (const q of this.p[i]) {
      if (lng < q.w || lng > q.e || lat < q.s || lat > q.n) continue; let inside = false;
      for (const r of q.rings) for (let a = 0, b = r.length - 1; a < r.length; b = a++) { const [x1, y1] = r[a], [x2, y2] = r[b]; if ((y1 > lat) !== (y2 > lat) && lng < (x2 - x1) * (lat - y1) / (y2 - y1) + x1) inside = !inside; }
      if (inside) return i;
    } return -1;
  }
  near(lng, lat) { // the outlines are simplified, so test up to about 6 km inland from a coastal point
    let c = this.at(lng, lat); if (c >= 0) return c; const k = 1 / Math.max(.1, Math.cos(lat * RAD));
    for (const r of [.025, .055]) for (let a = 0; a < 8; a++) { c = this.at(lng + Math.cos(a * Math.PI / 4) * r * k, lat + Math.sin(a * Math.PI / 4) * r); if (c >= 0) return c; }
    return -1;
  }
  /* If the corners and the centre of a 16 x 16 group are in one country, the whole group is. Otherwise test each block. */
  tag(f, keys) {
    const G = this.g ||= new Map();
    for (const key of keys || f.blocks.keys()) {
      const b = f.blocks.get(key); if (!b || b.c !== undefined) continue; const bx = key % 65536, by = (key - bx) / 65536, gx = bx >> 4, gy = by >> 4, g = gx + gy * 4096; let c = G.get(g);
      if (c === undefined) { const at = (x, y) => this.near(xLng((gx + x) * 1024), yLat((gy + y) * 1024)); c = at(.5, .5); for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]]) if (at(x, y) !== c) { c = -2; break; } G.set(g, c); }
      b.c = c === -2 ? this.near(xLng(bx * 64 + 32), yLat(by * 64 + 32)) : c;
    }
  }
  nearestCity(lng, lat, maxKm = 60) { let best = null, m = maxKm * 1000; for (const c of this.cities) { if (Math.abs(c[2] - lat) > 1.2) continue; const d = hav(lng, lat, c[1], c[2]); if (d < m) { m = d; best = c; } } return best; }
}

/* ---------- file formats ---------- */
const FileIO = {
  async inflate(bytes, kind) { return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream(kind))).arrayBuffer()); },
  async unzip(buf) {
    const v = new DataView(buf), u = new Uint8Array(buf), out = []; let e = buf.byteLength - 22; while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
    if (e < 0) throw Error('This .zip file could not be read.');
    let o = v.getUint32(e + 16, true);
    for (let n = v.getUint16(e + 10, true); n--;) {
      const m = v.getUint16(o + 10, true), size = v.getUint32(o + 20, true), nl = v.getUint16(o + 28, true), at = v.getUint32(o + 42, true), name = new TextDecoder().decode(u.subarray(o + 46, o + 46 + nl));
      const st = at + 30 + v.getUint16(at + 26, true) + v.getUint16(at + 28, true), raw = u.slice(st, st + size);
      if (size && !name.endsWith('/') && !name.startsWith('__MACOSX')) out.push({ name: name.split('/').pop(), bytes: m ? await this.inflate(raw, 'deflate-raw') : raw });
      o += 46 + nl + v.getUint16(o + 30, true) + v.getUint16(o + 32, true);
    } return out;
  },
  /* Fog of World "Sync" tiles use the same 2^22 grid: 512 x 512 tiles of 128 x 128 blocks. */
  async fow(name, bytes) {
    const mask = 'olhwjsktri', id = [...name.slice(4, -2)].reduce((s, c) => s * 10 + mask.indexOf(c), 0), tx = id % 512, ty = Math.floor(id / 512);
    const d = await this.inflate(bytes, 'deflate'), h = new DataView(d.buffer), keys = [], at = [];
    for (let i = 0; i < 16384; i++) { const k = h.getUint16(i * 2, true); if (k) { keys.push(tx * 128 + (i & 127) + (ty * 128 + (i >> 7)) * 65536); at.push(32768 + (k - 1) * 515); } }
    const data = new Uint8Array(keys.length * 512); at.forEach((a, i) => data.set(d.subarray(a, a + 512), i * 512)); return { keys, data };
  },
  isFow: name => /^[0-9a-f]{4}[olhwjsktri]+..$/.test(name),
  /* A silent stretch of more than 10 minutes and 2 km starts a new line. */
  split(pts) { const out = []; let cur = [], p; for (const q of pts) { if (!isFinite(q[0]) || !isFinite(q[1])) continue; if (p && q[2] && p[2] && q[2] - p[2] > 6e5 && hav(p[0], p[1], q[0], q[1]) > 2000) { out.push(cur); cur = []; } cur.push(q); p = q; } if (cur.length) out.push(cur); return out; },
  text(name, txt) { // returns [{name, lines: [[lng, lat, time], ...][]}]
    const base = name.replace(/\.[^.]+$/, ''), T = s => { const t = Date.parse(s); return isNaN(t) ? 0 : t; };
    if (/^\s*[\[{]/.test(txt)) {
      const j = JSON.parse(txt); if (j.app === 'clearing') return { backup: j };
      const geo = s => { const m = String(s?.latLng || s || '').match(/-?\d+(\.\d+)?/g); return m && m.length > 1 ? [+m[1], +m[0]] : null; };
      if (j.features || j.type) {
        const lines = [], walk = g => { if (!g) return; const c = g.coordinates; if (g.type === 'LineString') lines.push(c); else if (g.type === 'MultiLineString') lines.push(...c); else if (g.type === 'Point') lines.push([c]); else if (g.type === 'MultiPoint') c.forEach(p => lines.push([p])); else if (g.geometries) g.geometries.forEach(walk); };
        (j.features || [j]).forEach(f => walk(f.geometry || f)); return [{ name: base, lines: lines.map(l => l.map(p => [p[0], p[1], 0])) }];
      }
      if (j.locations) return [{ name: 'Google location history', lines: this.split(j.locations.filter(p => p.latitudeE7 && (p.accuracy || 0) < 200).map(p => [p.longitudeE7 / 1e7, p.latitudeE7 / 1e7, p.timestamp ? T(p.timestamp) : +p.timestampMs || 0])) }];
      const segs = Array.isArray(j) ? j : j.semanticSegments;
      if (segs) {
        const lines = []; for (const s of segs) {
          const t = T(s.startTime);
          if (s.timelinePath) lines.push(s.timelinePath.map(p => { const g = geo(p.point); return g && [...g, p.time ? T(p.time) : t + (+p.durationMinutesOffsetFromStartTime || 0) * 6e4]; }).filter(Boolean));
          if (s.activity) { const a = geo(s.activity.start), b = geo(s.activity.end); if (a) lines.push([[...a, t]]); if (b) lines.push([[...b, T(s.endTime)]]); }
          const v = geo(s.visit?.topCandidate?.placeLocation); if (v) lines.push([[...v, t]]);
        } return [{ name: 'Google Timeline', lines }];
      }
      throw Error('This JSON file does not contain a location format that Clearing supports.');
    }
    const doc = new DOMParser().parseFromString(txt, 'text/xml'), all = (el, t) => [...el.getElementsByTagNameNS('*', t)], first = (el, t) => all(el, t)[0]?.textContent.trim();
    if (doc.querySelector('parsererror')) throw Error('This file could not be read. Supported formats are GPX, KML, KMZ, GeoJSON, and Google Timeline.');
    const res = [];
    if (all(doc, 'gpx').length) {
      const pt = p => [+p.getAttribute('lon'), +p.getAttribute('lat'), T(first(p, 'time'))];
      for (const k of all(doc, 'trk')) res.push({ name: first(k, 'name') || base, lines: all(k, 'trkseg').flatMap(s => this.split(all(s, 'trkpt').map(pt))) });
      for (const k of all(doc, 'rte')) res.push({ name: first(k, 'name') || base, lines: this.split(all(k, 'rtept').map(pt)) });
      const w = all(doc, 'wpt'); if (w.length) res.push({ name: base + ' waypoints', lines: w.map(p => [pt(p)]) });
    } else {
      const lines = []; for (const c of all(doc, 'coordinates')) if (!/Ring/.test(c.parentNode.localName)) lines.push(c.textContent.trim().split(/\s+/).map(s => { const a = s.split(','); return [+a[0], +a[1], 0]; }));
      for (const k of all(doc, 'Track')) { const w = all(k, 'when').map(e => T(e.textContent)); lines.push(...this.split(all(k, 'coord').map((c, i) => { const a = c.textContent.trim().split(/\s+/); return [+a[0], +a[1], w[i] || 0]; }))); }
      res.push({ name: first(doc, 'name') || base, lines });
    }
    return res.filter(r => r.lines.some(l => l.length));
  },
  gpx(ops, esc) { return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Clearing" xmlns="http://www.topografix.com/GPX/1/1">\n${ops.map(o => `<trk><name>${esc(o.name)}</name>${o.parts.filter(p => !p.e).map(p => { let s = '<trkseg>'; for (let i = 0; i < p.s.length; i += 3) s += `<trkpt lat="${p.s[i + 1]}" lon="${p.s[i]}">${p.s[i + 2] ? `<time>${new Date(p.s[i + 2]).toISOString()}</time>` : ''}</trkpt>`; return s + '</trkseg>'; }).join('')}</trk>`).join('\n')}\n</gpx>`; }
};

/* Points along the shortest path over the globe, for flights and other long routes. */
function greatCircle(a, b) {
  const v = p => { const c = Math.cos(p[1] * RAD); return [c * Math.cos(p[0] * RAD), c * Math.sin(p[0] * RAD), Math.sin(p[1] * RAD)]; }, A = v(a), B = v(b);
  const w = Math.acos(Math.max(-1, Math.min(1, A[0] * B[0] + A[1] * B[1] + A[2] * B[2]))), n = Math.max(1, Math.ceil(w * 6371 / 25)), out = [];
  if (w < 1e-9) return [a, b];
  for (let i = 0; i <= n; i++) { const p = Math.sin((1 - i / n) * w) / Math.sin(w), q = Math.sin(i / n * w) / Math.sin(w), x = p * A[0] + q * B[0], y = p * A[1] + q * B[1], z = p * A[2] + q * B[2]; out.push([Math.atan2(y, x) / RAD, Math.atan2(z, Math.hypot(x, y)) / RAD]); }
  return out;
}
if (typeof module !== 'undefined') module.exports = { Fog, Atlas, FileIO, fogMask, greatCircle, hav, lngX, latY, xLng, yLat, cellKm2 };
