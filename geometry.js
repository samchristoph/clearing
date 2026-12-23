/* Multisect engine. Every cleared area is a shape: a circle around a marker, a corridor along a path,
   or a boundary. Shapes are drawn straight into map tiles, so any distance can change at any time.
   This file runs on the page and in the statistics worker. */
'use strict';
const RAD = Math.PI / 180, EARTH_M = 40075016.686, R_KM = 6371.0088;
const mx = lng => lng / 360 + .5, my = lat => { const s = Math.sin(Math.max(-89.5, Math.min(89.5, lat)) * RAD); return .5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI); };
const ulng = x => (x - .5) * 360, ulat = y => Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) / RAD, cosY = y => 1 / Math.cosh(Math.PI * (1 - 2 * y));
const wrapLng = l => ((l + 180) % 360 + 360) % 360 - 180;
function hav(a, b, c, d) { const p = Math.sin((d - b) * RAD / 2), q = Math.sin((c - a) * RAD / 2); return 2000 * R_KM * Math.asin(Math.min(1, Math.sqrt(p * p + Math.cos(b * RAD) * Math.cos(d * RAD) * q * q))); }
const unit = (lng, lat) => { const c = Math.cos(lat * RAD); return [c * Math.cos(lng * RAD), c * Math.sin(lng * RAD), Math.sin(lat * RAD)]; };

/* Points along the shortest path over the globe. */
function greatCircle(a, b, stepKm = 25) {
  const A = unit(a[0], a[1]), B = unit(b[0], b[1]), w = Math.acos(Math.max(-1, Math.min(1, A[0] * B[0] + A[1] * B[1] + A[2] * B[2]))), n = Math.max(1, Math.ceil(w * R_KM / stepKm)), out = [];
  if (w < 1e-9) return [a, b]; let last = a[0];
  for (let i = 0; i <= n; i++) { const p = Math.sin((1 - i / n) * w) / Math.sin(w), q = Math.sin(i / n * w) / Math.sin(w), x = p * A[0] + q * B[0], y = p * A[1] + q * B[1], z = p * A[2] + q * B[2]; let l = Math.atan2(y, x) / RAD; while (l - last > 180) l -= 360; while (l - last < -180) l += 360; last = l; out.push([l, Math.atan2(z, Math.hypot(x, y)) / RAD]); }
  return out;
}
/* The outline of a true circle on the globe, as lng/lat pairs that never jump by 360 degrees. */
function geoCircle(lng, lat, km, n = 96) {
  const d = km / R_KM, sl = Math.sin(lat * RAD), cl = Math.cos(lat * RAD), out = []; let last = lng;
  for (let i = 0; i <= n; i++) { const b = i / n * 2 * Math.PI, s = sl * Math.cos(d) + cl * Math.sin(d) * Math.cos(b); let l = lng + Math.atan2(Math.sin(b) * Math.sin(d) * cl, Math.cos(d) - sl * s) / RAD; while (l - last > 180) l -= 360; while (l - last < -180) l += 360; last = l; out.push([l, Math.asin(s) / RAD]); }
  const turn = out[n][0] - out[0][0]; if (Math.abs(turn) > 180) { const top = lat > 0 ? 89.5 : -89.5; out.push([out[n][0], top], [out[0][0], top]); } // the circle contains a pole
  return out;
}

/* ---------- shapes ---------- */
const box4 = xy => { let a = 9, b = 9, c = -9, d = -9; for (let i = 0; i < xy.length; i += 2) { if (xy[i] < a) a = xy[i]; if (xy[i] > c) c = xy[i]; if (xy[i + 1] < b) b = xy[i + 1]; if (xy[i + 1] > d) d = xy[i + 1]; } return [a, b, c, d]; };
const grow = (b, m) => [b[0] - m, b[1] - m, b[2] + m, b[3] + m];
const flat = ring => { const o = new Float64Array(ring.length * 2); ring.forEach((p, i) => { o[i * 2] = mx(p[0]); o[i * 2 + 1] = my(p[1]); }); return o; };
function pathChunks(parts, tolM) { // keeps points at least tolM apart, in pieces with their own bounds
  const out = [];
  for (const s of parts) {
    if (!s.length) continue; let cur = [], lx = null, ly = 0, y0 = 0, prev = null; const push = () => { if (cur.length) { const xy = Float64Array.from(cur); out.push({ xy, b: box4(xy) }); } };
    for (let i = 0; i < s.length; i += 3) {
      let x = mx(s[i]); const y = my(s[i + 1]); if (prev !== null) { while (x - prev > .5) x -= 1; while (x - prev < -.5) x += 1; }
      if (lx !== null && i < s.length - 3 && Math.hypot(x - lx, y - ly) * EARTH_M * cosY(y) < tolM) continue;
      prev = x; if (cur.length >= 256 || (cur.length > 2 && Math.abs(y - y0) > .003)) { const px = cur[cur.length - 2], py = cur[cur.length - 1]; push(); cur = [px, py]; y0 = py; } if (!cur.length) y0 = y; cur.push(x, y); lx = x; ly = y;
    } push();
  } return out;
}
const cache = new WeakMap();
/* items: {type:'marker'|'path'|'area', ...}; reach: {pin, path} in km; world: country outlines for whole-country areas */
function compile(item, reach, world) {
  const r = item.type === 'area' ? 0 : item.r ?? (item.type === 'marker' ? reach.pin : reach.path), n = item.parts ? item.parts.reduce((s, p) => s + p.length, 0) : 0, tag = r + ':' + n + ':' + (item.v || 0); let c = cache.get(item); if (c && c.tag === tag) return c.shape;
  let shape;
  if (item.type === 'marker') {
    if (r < 20) { const x = mx(item.x), y = my(item.y), m = r * 1000 / (EARTH_M * cosY(y)); shape = { k: 0, x, y, m, b: [x - m, y - m, x + m, y + m], det: r * 1000 }; }
    else { const xy = flat(geoCircle(item.x, item.y, r)); shape = { k: 2, rings: [xy], b: box4(xy), det: r * 1000, x: mx(item.x), y: my(item.y) }; }
  } else if (item.type === 'path') {
    const base = Math.max(8, Math.min(2000, r * 60)), lods = c?.parts === item.parts && c.n === n ? c.lods : [base, base * 6, base * 40].map(t => ({ t, c: pathChunks(item.parts, t) })); let b = [9, 9, -9, -9]; for (const q of lods[0].c) b = [Math.min(b[0], q.b[0]), Math.min(b[1], q.b[1]), Math.max(b[2], q.b[2]), Math.max(b[3], q.b[3])];
    const cy = Math.max(.05, Math.min(cosY(Math.max(0, b[1])), cosY(Math.min(1, b[3])))); shape = { k: 1, lods, r: r * 1000, b: grow(b, r * 1000 / (EARTH_M * cy)), det: r * 1000 }; c = { lods };
  } else {
    let rings = item.rings; if (item.country && world) { const g = world.features.find(f => f.properties.n === item.country)?.geometry; rings = g ? (g.type === 'Polygon' ? g.coordinates : g.coordinates.flat()) : []; }
    const f = (rings || []).map(flat), all = f.map(box4), b = all.reduce((p, q) => [Math.min(p[0], q[0]), Math.min(p[1], q[1]), Math.max(p[2], q[2]), Math.max(p[3], q[3])], [9, 9, -9, -9]);
    shape = { k: 2, rings: f, rb: all, b, det: Math.sqrt((b[2] - b[0]) * (b[3] - b[1])) * EARTH_M * cosY(Math.max(0, Math.min(1, (b[1] + b[3]) / 2))) / 14 };
  }
  if (item.type === 'marker') { shape.u = unit(item.x, item.y); shape.km = r; }
  shape.e = item.e ? 1 : 0; cache.set(item, { tag, shape, lods: c?.lods, parts: item.parts, n }); return shape;
}

/* Draws every shape that touches the tile in white. Shapes that add fog erase what came before them. */
function drawShapes(g, shapes, z, x, y, size, pad, minPx) {
  const k = size * 2 ** z, m = pad / k, w = 1 / 2 ** z, t = [x * w - m, y * w - m, (x + 1) * w + m, (y + 1) * w + m], mpp = EARTH_M / k; let any = false;
  g.fillStyle = g.strokeStyle = '#fff'; g.lineCap = g.lineJoin = 'round';
  for (const s of shapes) for (let o = -1; o <= 1; o++) {
    const slack = minPx * 2 / k; if (s.b[0] + o > t[2] + slack || s.b[2] + o < t[0] - slack || s.b[1] > t[3] + slack || s.b[3] < t[1] - slack) continue;
    const X = v => (v + o - x * w) * k + pad, Y = v => (v - y * w) * k + pad; g.globalCompositeOperation = s.e ? 'destination-out' : 'source-over'; any = true;
    if (s.k === 0) { g.beginPath(); g.arc(X(s.x), Y(s.y), Math.max(minPx, s.m * k), 0, 7); g.fill(); }
    else if (s.k === 1) {
      const px = mpp * cosY((t[1] + t[3]) / 2), lod = s.lods.findLast(l => l.t <= px * 1.5) || s.lods[0];
      for (const c of lod.c) { const cy = cosY((c.b[1] + c.b[3]) / 2), hw = Math.max(minPx, s.r / (mpp * cy)), h = hw / k; if (c.b[0] + o - h > t[2] || c.b[2] + o + h < t[0] || c.b[1] - h > t[3] || c.b[3] + h < t[1]) continue; g.lineWidth = hw * 2; g.beginPath(); g.moveTo(X(c.xy[0]), Y(c.xy[1])); if (c.xy.length === 2) g.lineTo(X(c.xy[0]) + .01, Y(c.xy[1])); for (let i = 2; i < c.xy.length; i += 2) g.lineTo(X(c.xy[i]), Y(c.xy[i + 1])); g.stroke(); }
    } else {
      g.beginPath(); s.rings.forEach((r, j) => { const b = s.rb?.[j]; if (b && (b[0] + o > t[2] || b[2] + o < t[0] || b[1] > t[3] || b[3] < t[1])) return; g.moveTo(X(r[0]), Y(r[1])); for (let i = 2; i < r.length; i += 2) g.lineTo(X(r[i]), Y(r[i + 1])); g.closePath(); }); g.fill('evenodd');
      if (s.x !== undefined && s.det / (mpp * cosY(s.y)) < minPx) { g.beginPath(); g.arc(X(s.x), Y(s.y), minPx, 0, 7); g.fill(); }
    }
  }
  g.globalCompositeOperation = 'source-over'; return any;
}
const canvas = (w, h) => { if (typeof document === 'undefined') return new OffscreenCanvas(w, h); const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };

/* ---------- fog tiles ---------- */
const NOISE = typeof document === 'undefined' ? null : (() => {
  const S = 1024, out = new Float32Array(S * S); let seed = 7; const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  for (let o = 0, cells = 6, amp = .5; o < 5; o++, cells *= 2, amp *= .52) {
    const g = new Float32Array(cells * cells); for (let i = 0; i < g.length; i++) g[i] = rnd(); const ix = new Int32Array(S), jx = new Int32Array(S), fx = new Float32Array(S);
    for (let x = 0; x < S; x++) { const u = x * cells / S, i = Math.floor(u), f = u - i; ix[x] = i; jx[x] = (i + 1) % cells; fx[x] = f * f * (3 - 2 * f); }
    for (let y = 0; y < S; y++) { const a = ix[y] * cells, b = jx[y] * cells, t = fx[y]; for (let x = 0; x < S; x++) { const p = g[a + ix[x]] + (g[a + jx[x]] - g[a + ix[x]]) * fx[x], q = g[b + ix[x]] + (g[b + jx[x]] - g[b + ix[x]]) * fx[x]; out[y * S + x] += (p + (q - p) * t) * amp; } }
  } const u8 = new Uint8Array(S * S); for (let i = 0; i < out.length; i++) u8[i] = Math.max(0, Math.min(255, (out[i] - .28) / .44 * 255)); return u8;
})();
function blur(src, W, r) {
  const t = new Uint8Array(W * W), out = new Uint8Array(W * W), d = 2 * r + 1;
  for (let y = 0; y < W; y++) { let s = 0; const o = y * W; for (let x = 0; x < r; x++) s += src[o + x]; for (let x = 0; x < W; x++) { if (x + r < W) s += src[o + x + r]; if (x - r - 1 >= 0) s -= src[o + x - r - 1]; t[o + x] = s / d; } }
  for (let x = 0; x < W; x++) { let s = 0; for (let y = 0; y < r; y++) s += t[y * W + x]; for (let y = 0; y < W; y++) { if (y + r < W) s += t[(y + r) * W + x]; if (y - r - 1 >= 0) s -= t[(y - r - 1) * W + x]; out[y * W + x] = s / d; } } return out;
}
const PAD = 12, TW = 256 + PAD * 2, GS = 4, GN = TW / GS; let tc = null, tg = null, fc = null, fg = null; const fld = new Float32Array(GN * GN);
const grey = t => { const v = Math.round(255 * Math.max(0, Math.min(1, t))); return `rgb(${v},${v},${v})`; };
/* Draws shapes with a gradient edge, as grey values: white is clear, and black is fog. Overlapping gradients keep the brighter value,
   so a cluster of places does not push its edge outward. Small shapes use canvas gradients. Large ones use true distances,
   which are sampled every 4 pixels and then scaled up. fade is the part of each distance that fades, from 0 to 1. */
function drawSoft(g, shapes, z, x, y, fade, polyKm) {
  const k = 256 * 2 ** z, w = 1 / 2 ** z, m = PAD / k, t = [x * w - m, y * w - m, (x + 1) * w + m, (y + 1) * w + m], mpp = EARTH_M / k, midCos = cosY(Math.max(0, Math.min(1, (t[1] + t[3]) / 2))); let any = false, used = false, dir = null; fade = Math.max(.02, fade);
  g.globalCompositeOperation = 'source-over'; g.fillStyle = '#000'; g.fillRect(0, 0, TW, TW); g.lineCap = g.lineJoin = 'round'; g.imageSmoothingEnabled = true;
  const gx = i => x * w + ((i + .5) * GS - PAD) / k, gy = j => y * w + ((j + .5) * GS - PAD) / k;
  const units = () => { if (dir) return dir; dir = new Float64Array(GN * GN * 3); for (let j = 0, q = 0; j < GN; j++) for (let i = 0; i < GN; i++, q += 3) { const u = unit(ulng(gx(i)), ulat(gy(j))); dir[q] = u[0]; dir[q + 1] = u[1]; dir[q + 2] = u[2]; } return dir; };
  const flush = op => { if (!used) return; const im = fg.createImageData(GN, GN); for (let i = 0; i < fld.length; i++) { const v = op ? 255 - fld[i] * 255 : fld[i] * 255; im.data[i * 4] = im.data[i * 4 + 1] = im.data[i * 4 + 2] = v; im.data[i * 4 + 3] = 255; } fg.putImageData(im, 0, 0); g.globalCompositeOperation = op ? 'darken' : 'lighten'; g.drawImage(fc, 0, 0, TW, TW); fld.fill(0); used = false; };
  const edges = (xy, o, widthKm, full) => { // distance from each sample to a line; full is where the gradient reaches white
    used = true; const h = widthKm * 1000, pad = h / (EARTH_M * Math.max(.02, midCos)) * 1.5; for (let i = 2; i < xy.length || (i === 2 && xy.length === 2); i += 2) {
      const ax = xy[i - 2] + o, ay = xy[i - 1], bx = (xy[i] ?? xy[i - 2]) + o, by = xy[i + 1] ?? xy[i - 1]; if (Math.min(ax, bx) - pad > t[2] || Math.max(ax, bx) + pad < t[0] || Math.min(ay, by) - pad > t[3] || Math.max(ay, by) + pad < t[1]) continue; const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
      for (let j = 0; j < GN; j++) { const py = gy(j), sc = EARTH_M * cosY(py); for (let n = 0; n < GN; n++) { const px = gx(n), u = L ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L)) : 0, d = Math.hypot(px - ax - u * dx, py - ay - u * dy) * sc; if (d < h) { const v = Math.min(1, (h - d) / (h - full * 1000)), q = j * GN + n; if (v > fld[q]) fld[q] = v; } } } } };
  let op = 0; for (const s of shapes) {
    if (s.e !== op) { flush(op); op = s.e; } const tone = v => grey(s.e ? 1 - v : v), mode = s.e ? 'darken' : 'lighten', fw = s.k === 2 && !s.u ? fade * Math.min(polyKm, s.det * 1.4 / 1000) : 0, ex = fw * 1000 / (EARTH_M * Math.max(.05, midCos)) * 1.3;
    for (let o = -1; o <= 1; o++) {
      const sl = 4 / k + ex; if (s.b[0] + o > t[2] + sl || s.b[2] + o < t[0] - sl || s.b[1] > t[3] + sl || s.b[3] < t[1] - sl) continue; any = true; const X = v => (v + o - x * w) * k + PAD, Y = v => (v - y * w) * k + PAD;
      if (s.u) {
        const px = s.km * 1000 / (mpp * cosY(s.y));
        if (px >= 24 || (s.km > 300 && px > 4)) { const D = units(), lim = Math.cos(Math.min(Math.PI, s.km / R_KM)), span = s.km * fade; used = true; for (let i = 0, q = 0; i < fld.length; i++, q += 3) { const c = D[q] * s.u[0] + D[q + 1] * s.u[1] + D[q + 2] * s.u[2]; if (c > lim) { const v = Math.min(1, (s.km - Math.acos(Math.min(1, c)) * R_KM) / span); if (v > fld[i]) fld[i] = v; } } break; }
        const r = Math.max(1.6, px), cx = X(s.x), cy = Y(s.y); g.globalCompositeOperation = mode; if (px < 3) g.fillStyle = tone(1); else { const q = g.createRadialGradient(cx, cy, r * (1 - fade), cx, cy, r); q.addColorStop(0, tone(1)); q.addColorStop(1, tone(0)); g.fillStyle = q; } g.beginPath(); g.arc(cx, cy, r, 0, 7); g.fill();
      } else if (s.k === 1) {
        const lod = s.lods.findLast(l => l.t <= mpp * midCos * 1.5) || s.lods[0], km = s.r / 1000;
        for (const c of lod.c) {
          const cc = cosY((c.b[1] + c.b[3]) / 2), hw = s.r / (mpp * cc), h = Math.max(1.6, hw) / k; if (c.b[0] + o - h > t[2] || c.b[2] + o + h < t[0] || c.b[1] - h > t[3] || c.b[3] + h < t[1]) continue; if (hw >= 24) { edges(c.xy, o, km, km * (1 - fade)); continue; }
          g.globalCompositeOperation = mode; g.beginPath(); g.moveTo(X(c.xy[0]), Y(c.xy[1])); if (c.xy.length === 2) g.lineTo(X(c.xy[0]) + .01, Y(c.xy[1])); for (let i = 2; i < c.xy.length; i += 2) g.lineTo(X(c.xy[i]), Y(c.xy[i + 1])); const n = hw < 3 ? 1 : Math.max(2, Math.ceil(hw * fade / 1.5)); for (let i = 1; i <= n; i++) { g.strokeStyle = tone(i / n); g.lineWidth = 2 * Math.max(1.6, hw * (1 - fade * (i - 1) / n)); g.stroke(); }
        }
      } else {
        const fp = fw * 1000 / (mpp * midCos), P = new Path2D(); s.rings.forEach((r, j) => { const b = s.rb?.[j]; if (b && (b[0] + o > t[2] + sl || b[2] + o < t[0] - sl || b[1] > t[3] + sl || b[3] < t[1] - sl)) return; P.moveTo(X(r[0]), Y(r[1])); for (let i = 2; i < r.length; i += 2) P.lineTo(X(r[i]), Y(r[i + 1])); P.closePath(); if (fp >= 24) edges(r, o, fw, 0); });
        g.globalCompositeOperation = mode; if (fp < 24 && fp > 1) { const n = Math.ceil(fp / 2); for (let i = 1; i <= n; i++) { g.strokeStyle = tone(i / (n + 1)); g.lineWidth = 2 * fp * (1 - (i - 1) / n); g.stroke(P); } } g.fillStyle = tone(1); g.fill(P, 'evenodd');
      }
    }
  } flush(op); return any;
}
/* look: {fog, shade, rim, density, fade, polyKm, mode ('fog' or 'glow')} */
function fogTile(shapes, z, x, y, look) {
  if (!tc) { tc = canvas(TW, TW); tg = tc.getContext('2d', { willReadFrequently: true }); fc = canvas(GN, GN); fg = fc.getContext('2d'); }
  let m = null; if (drawSoft(tg, shapes, z, x, y, look.fade, look.polyKm)) { const d = tg.getImageData(0, 0, TW, TW).data; m = new Uint8Array(TW * TW); for (let i = 0, j = 0; i < m.length; i++, j += 4) m[i] = d[j]; m = blur(m, TW, 1); }
  const im = new ImageData(256, 256), d = im.data, [R, G, B] = look.fog, [r, g, b] = look.shade, [er, eg, eb] = look.rim, den = look.density * 255, nx = (x & 3) * 256, ny = (y & 3) * 256, glow = look.mode === 'glow', tear = .12 + look.fade * .5, thin = 1 - look.fade * .8;
  if (glow && !m) return createImageBitmap(im);
  for (let j = 0, o = 0; j < 256; j++) for (let i = 0; i < 256; i++, o += 4) {
    let v = m ? m[(j + PAD) * TW + i + PAD] / 255 : 0; const n = NOISE[(ny + j) * 1024 + nx + i] / 255;
    if (v > 0 && v < 1) v = Math.max(0, Math.min(1, v + (n - .5) * tear * 4 * v * (1 - v))); // the noise makes the edge look like cloud
    v = v * v * (3 - 2 * v); const e = v > 0 && v < 1 ? Math.min(1, 3.4 * v * (1 - v)) * thin : 0;
    if (glow) { d[o] = er; d[o + 1] = eg; d[o + 2] = eb; d[o + 3] = Math.max(v * den * .42, e * 235); continue; }
    const q = e * .75, p0 = r + (R - r) * n, p1 = g + (G - g) * n, p2 = b + (B - b) * n; d[o] = p0 + (er - p0) * q; d[o + 1] = p1 + (eg - p1) * q; d[o + 2] = p2 + (eb - p2) * q; d[o + 3] = den * (1 - v);
  } return createImageBitmap(im);
}

/* ---------- distance and territory tiles ---------- */
const BANDS = { km: [50, 100, 250, 500, 1000, 2000, 4000], mi: [50, 100, 250, 500, 1000, 1500, 2500].map(v => v * 1.609344) };
/* sites: Float32Array of unit vectors, three numbers for each site */
function fieldTile(kind, sites, z, x, y, o) {
  const im = new ImageData(256, 256), d = im.data, n = sites.length / 3; if (!n) return createImageBitmap(im);
  const k = 256 * 2 ** z, ST = 8, M = 256 / ST + 1, dot = new Float32Array(M * M), id = new Int32Array(M * M), P = (px, py) => unit(ulng((x * 256 + px) / k), ulat((y * 256 + py) / k));
  for (let j = 0; j < M; j++) for (let i = 0; i < M; i++) { const [a, b, c] = P(i * ST, j * ST); let best = -2, w = 0; for (let s = 0, q = 0; s < n; s++, q += 3) { const v = a * sites[q] + b * sites[q + 1] + c * sites[q + 2]; if (v > best) { best = v; w = s; } } dot[j * M + i] = Math.acos(Math.min(1, best)) * R_KM; id[j * M + i] = w; }
  if (kind === 'distance') {
    const cols = o.cols, bands = o.bands;
    for (let py = 0, q = 0; py < 256; py++) for (let px = 0; px < 256; px++, q += 4) {
      const i = px >> 3, j = py >> 3, u = (px & 7) / 8, v = (py & 7) / 8, a = dot[j * M + i], b = dot[j * M + i + 1], c = dot[(j + 1) * M + i], e = dot[(j + 1) * M + i + 1], km = (a + (b - a) * u) * (1 - v) + (c + (e - c) * u) * v; let w = 0; while (w < bands.length && km > bands[w]) w++;
      const C = cols[w], sl = Math.max(1e-6, Math.hypot((b - a) / 8, (c - a) / 8)), near = Math.min(w ? Math.abs(km - bands[w - 1]) : 1e9, w < bands.length ? Math.abs(km - bands[w]) : 1e9) / sl, line = near < 1; d[q] = line ? o.line[0] : C[0]; d[q + 1] = line ? o.line[1] : C[1]; d[q + 2] = line ? o.line[2] : C[2]; d[q + 3] = line ? 200 : 158;
    } return createImageBitmap(im);
  }
  const own = new Int32Array(257 * 257).fill(-1), rows = [...Array(257)].map((_, i) => i), at = (px, py) => { // compare only the sites that own the corners of this 8 px cell
    const c = own[py * 257 + px]; if (c >= 0) return c; const i = Math.min(M - 2, px >> 3), j = Math.min(M - 2, py >> 3), q = [id[j * M + i], id[j * M + i + 1], id[(j + 1) * M + i], id[(j + 1) * M + i + 1]]; let w = q[0];
    if (q[0] !== q[1] || q[0] !== q[2] || q[0] !== q[3]) { const [a, b, e] = P(px, py); let best = -2; for (const s of q) { const v = a * sites[s * 3] + b * sites[s * 3 + 1] + e * sites[s * 3 + 2]; if (v > best) { best = v; w = s; } } } return own[py * 257 + px] = w; };
  for (const py of rows.slice(0, 256)) for (let px = 0; px < 256; px++) { const s = at(px, py), q = (py * 256 + px) * 4, edge = at(px + 1, py) !== s || at(px, py + 1) !== s, C = o.cols[s % o.cols.length]; d[q] = edge ? o.line[0] : C[0]; d[q + 1] = edge ? o.line[1] : C[1]; d[q + 2] = edge ? o.line[2] : C[2]; d[q + 3] = edge ? 235 : 120; }
  return createImageBitmap(im);
}

/* ---------- cleared area, by country (runs in the worker) ---------- */
function measure(shapes, world, cities) {
  const W = 256, c1 = canvas(W, W), g1 = c1.getContext('2d', { willReadFrequently: true }), c2 = canvas(W, W), g2 = c2.getContext('2d', { willReadFrequently: true }), land = world.map(p => ({ k: 2, rings: [], rb: [], b: p.b, polys: p.polys })), by = new Float64Array(world.length), hit = new Set(); let total = 0, tiles = 0;
  const cx = cities.map(c => [mx(c[1]), my(c[2])]);
  const walk = (z, x, y, list) => {
    const w = 1 / 2 ** z, b = [x * w, y * w, (x + 1) * w, (y + 1) * w], on = list.filter(s => [-1, 0, 1].some(o => s.b[0] + o < b[2] && s.b[2] + o > b[0] && s.b[1] < b[3] && s.b[3] > b[1])); if (!on.some(s => !s.e)) return;
    const mpp = EARTH_M / (W * 2 ** z), det = Math.min(...on.map(s => s.det)), px = mpp * cosY((b[1] + b[3]) / 2);
    if (z < 2 || (px > det / 10 && z < 12)) { for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) walk(z + 1, x * 2 + i, y * 2 + j, on); return; }
    g1.clearRect(0, 0, W, W); drawShapes(g1, on, z, x, y, W, 0, 0); const row = new Float64Array(W); for (let j = 0; j < W; j++) { const m = mpp * cosY(b[1] + (j + .5) / W * w); row[j] = m * m / 1e6 / 255; }
    const sum = d => { let t = 0; for (let j = 0, q = 3; j < W; j++) { let s = 0; for (let i = 0; i < W; i++, q += 4) s += d[q]; t += s * row[j]; } return t; }, d = g1.getImageData(0, 0, W, W).data, a = sum(d); if (!a) return; total += a; tiles++;
    cx.forEach((p, i) => { if (p[0] >= b[0] && p[0] < b[2] && p[1] >= b[1] && p[1] < b[3] && d[(((p[1] - b[1]) / w * W | 0) * W + ((p[0] - b[0]) / w * W | 0)) * 4 + 3] > 127) hit.add(i); });
    land.forEach((L, i) => { if (L.b[0] > b[2] || L.b[2] < b[0] || L.b[1] > b[3] || L.b[3] < b[1]) return; const ps = L.polys.filter(q => q.b[0] < b[2] && q.b[2] > b[0] && q.b[1] < b[3] && q.b[3] > b[1]); if (!ps.length) return;
      g2.clearRect(0, 0, W, W); g2.globalCompositeOperation = 'source-over'; drawShapes(g2, ps, z, x, y, W, 0, 0); g2.globalCompositeOperation = 'destination-in'; g2.drawImage(c1, 0, 0); by[i] += sum(g2.getImageData(0, 0, W, W).data); });
  };
  walk(0, 0, 0, shapes); return { total, by: [...by], cities: [...hit], tiles };
}
const prepLand = world => world.features.map(f => { const g = f.geometry, polys = (g.type === 'Polygon' ? [g.coordinates] : g.coordinates).map(p => { const rings = p.map(flat); return { k: 2, rings, b: box4(rings[0]), det: 1 }; }); return { polys, b: polys.reduce((p, q) => [Math.min(p[0], q.b[0]), Math.min(p[1], q.b[1]), Math.max(p[2], q.b[2]), Math.max(p[3], q.b[3])], [9, 9, -9, -9]) }; });

/* ---------- places ---------- */
class Atlas {
  constructor(world, cities) { this.f = world.features; this.cities = cities; this.memo = new Map(); this.p = this.f.map(f => { const g = f.geometry; return (g.type === 'Polygon' ? [g.coordinates] : g.coordinates).map(rings => { let w = 180, s = 90, e = -180, n = -90; for (const [x, y] of rings[0]) { if (x < w) w = x; if (x > e) e = x; if (y < s) s = y; if (y > n) n = y; } return { rings, w, s, e, n }; }); }); }
  at(lng, lat) {
    for (let i = 0; i < this.p.length; i++) for (const q of this.p[i]) { if (lng < q.w || lng > q.e || lat < q.s || lat > q.n) continue; let inside = false; for (const r of q.rings) for (let a = 0, b = r.length - 1; a < r.length; b = a++) { const [x1, y1] = r[a], [x2, y2] = r[b]; if ((y1 > lat) !== (y2 > lat) && lng < (x2 - x1) * (lat - y1) / (y2 - y1) + x1) inside = !inside; } if (inside) return i; } return -1;
  }
  near(lng, lat) { // the outlines are simplified, so a point in the sea belongs to the closest coast within 40 km
    lng = wrapLng(lng); const key = lng.toFixed(2) + ',' + lat.toFixed(2); if (this.memo.has(key)) return this.memo.get(key); let c = this.at(lng, lat); const k = Math.cos(lat * RAD), D = .36;
    if (c < 0) { let best = D * D; this.p.forEach((ps, i) => { for (const q of ps) { if (lng < q.w - D / k || lng > q.e + D / k || lat < q.s - D || lat > q.n + D) continue; const r = q.rings[0]; for (let a = 1; a < r.length; a++) { const x1 = (r[a - 1][0] - lng) * k, y1 = r[a - 1][1] - lat, dx = (r[a][0] - r[a - 1][0]) * k, dy = r[a][1] - r[a - 1][1], L = dx * dx + dy * dy, t = L ? Math.max(0, Math.min(1, -(x1 * dx + y1 * dy) / L)) : 0, d = (x1 + t * dx) ** 2 + (y1 + t * dy) ** 2; if (d < best) { best = d; c = i; } } } }); }
    this.memo.set(key, c); return c;
  }
  nearestCity(lng, lat, maxKm = 60) { let best = null, m = maxKm * 1000; lng = wrapLng(lng); for (const c of this.cities) { if (Math.abs(c[2] - lat) > maxKm / 100) continue; const d = hav(lng, lat, c[1], c[2]); if (d < m) { m = d; best = c; } } return best; }
}

