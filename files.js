/* File formats: Multisect .msmap, GPX, KML, KMZ, GeoJSON, CSV, Google Timeline, Fog of World, and backups. */
'use strict';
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
  /* Fog of World "Sync" tiles: 512 x 512 tiles of 128 x 128 blocks. Each visited block becomes one point. */
  async fow(name, bytes) {
    const mask = 'olhwjsktri', id = [...name.slice(4, -2)].reduce((s, c) => s * 10 + mask.indexOf(c), 0), tx = id % 512, ty = Math.floor(id / 512), h = new DataView((await this.inflate(bytes, 'deflate')).buffer), out = [];
    for (let i = 0; i < 16384; i++) if (h.getUint16(i * 2, true)) { const x = (tx * 128 + (i & 127) + .5) / 65536, y = (ty * 128 + (i >> 7) + .5) / 65536; out.push([+(x * 360 - 180).toFixed(5), +ulat(y).toFixed(5), 0]); } return out;
  },
  isFow: name => /^[0-9a-f]{4}[olhwjsktri]+..$/.test(name),
  /* A silent stretch of more than 10 minutes and 2 km starts a new line. */
  split(pts) { const out = []; let cur = [], p; for (const q of pts) { if (!isFinite(q[0]) || !isFinite(q[1])) continue; if (p && q[2] && p[2] && q[2] - p[2] > 6e5 && hav(p[0], p[1], q[0], q[1]) > 2000) { out.push(cur); cur = []; } cur.push(q); p = q; } if (cur.length) out.push(cur); return out; },
  /* Returns a list of {name, lines: [[lng, lat, time], ...][], points: [[lng, lat, name], ...], areas: [{name, rings}]}. */
  text(name, txt) {
    const base = name.replace(/\.[^.]+$/, ''), T = s => { const t = Date.parse(s); return isNaN(t) ? 0 : t; };
    if (/^\s*[\[{]/.test(txt)) {
      const j = JSON.parse(txt); if (j.app === 'clearing' || j.app === 'multisect') return { backup: j };
      if (Array.isArray(j) && j.length && Array.isArray(j[0])) { // Multisect export: [[latitude, longitude], ...]
        const points = j.filter(p => p.length > 1 && isFinite(p[0]) && isFinite(p[1]) && Math.abs(p[0]) <= 90 && Math.abs(p[1]) <= 180).map(p => [+p[1], +p[0], typeof p[2] === 'string' ? p[2] : '']); if (!points.length) throw Error(`“${name}” does not contain any [latitude, longitude] pairs.`); return [{ name: base, lines: [], points }];
      }
      if (Array.isArray(j) && j[0] && isFinite(j[0].lat ?? j[0].latitude)) return [{ name: base, lines: [], points: j.map(p => [+(p.lng ?? p.lon ?? p.longitude), +(p.lat ?? p.latitude), p.name || p.title || '']).filter(p => isFinite(p[0]) && isFinite(p[1])) }];
      const geo = s => { const m = String(s?.latLng || s || '').match(/-?\d+(\.\d+)?/g); return m && m.length > 1 ? [+m[1], +m[0]] : null; };
      if (j.features || j.type) {
        const lines = [], points = [], areas = [], walk = (g, n) => { if (!g) return; const c = g.coordinates; if (g.type === 'LineString') lines.push(c); else if (g.type === 'MultiLineString') lines.push(...c); else if (g.type === 'Point') points.push([c[0], c[1], n]); else if (g.type === 'MultiPoint') c.forEach(p => points.push([p[0], p[1], n])); else if (g.type === 'Polygon') areas.push({ name: n, rings: c }); else if (g.type === 'MultiPolygon') areas.push({ name: n, rings: c.flat() }); else if (g.geometries) g.geometries.forEach(q => walk(q, n)); };
        (j.features || [j]).forEach(f => walk(f.geometry || f, f.properties?.name || f.properties?.title || '')); return [{ name: base, points, areas, lines: lines.map(l => l.map(p => [p[0], p[1], 0])) }];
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
      throw Error('This JSON file does not contain a location format that Multisect supports.');
    }
    if (/\.csv$/i.test(name)) {
      const rows = txt.trim().split(/\r?\n/).map(r => r.split(/[,;\t]/).map(c => c.trim().replace(/^"|"$/g, ''))), h = rows[0].map(c => c.toLowerCase()), la = h.findIndex(c => /^lat/.test(c)), lo = h.findIndex(c => /^(lon|lng)/.test(c)), nm = h.findIndex(c => /name|title/.test(c)), head = la >= 0 && lo >= 0;
      const points = rows.slice(head ? 1 : 0).map(r => [+r[head ? lo : 1], +r[head ? la : 0], nm >= 0 ? r[nm] : '']).filter(p => isFinite(p[0]) && isFinite(p[1])); if (!points.length) throw Error(`“${name}” needs latitude and longitude columns.`); return [{ name: base, lines: [], points }];
    }
    const doc = new DOMParser().parseFromString(txt, 'text/xml'), all = (el, t) => [...el.getElementsByTagNameNS('*', t)], first = (el, t) => all(el, t)[0]?.textContent.trim();
    if (doc.querySelector('parsererror')) throw Error('This file could not be read. Supported formats are .msmap, GPX, KML, KMZ, GeoJSON, CSV, and Google Timeline.');
    const res = [];
    if (all(doc, 'gpx').length) {
      const pt = p => [+p.getAttribute('lon'), +p.getAttribute('lat'), T(first(p, 'time'))];
      for (const k of all(doc, 'trk')) res.push({ name: first(k, 'name') || base, lines: all(k, 'trkseg').flatMap(s => this.split(all(s, 'trkpt').map(pt))) });
      for (const k of all(doc, 'rte')) res.push({ name: first(k, 'name') || base, lines: this.split(all(k, 'rtept').map(pt)) });
      const w = all(doc, 'wpt'); if (w.length) res.push({ name: base, lines: [], points: w.map(p => [pt(p)[0], pt(p)[1], first(p, 'name') || '']) });
    } else {
      const lines = [], points = [], areas = [], cs = c => c.textContent.trim().split(/\s+/).map(q => { const a = q.split(','); return [+a[0], +a[1], 0]; }), nameOf = e => { while (e && e.localName !== 'Placemark') e = e.parentNode; return e ? first(e, 'name') || '' : ''; };
      for (const c of all(doc, 'coordinates')) { const t = c.parentNode.localName, l = cs(c); if (/Ring/.test(t)) { let q = c.parentNode; while (q && q.localName !== 'Polygon') q = q.parentNode; let a = areas.find(a => a.q === q); if (!a) areas.push(a = { q, name: nameOf(c), rings: [] }); a.rings.push(l.map(p => [p[0], p[1]])); } else if (t === 'Point') points.push([l[0][0], l[0][1], nameOf(c)]); else lines.push(l); }
      areas.forEach(a => delete a.q);
      for (const k of all(doc, 'Track')) { const w = all(k, 'when').map(e => T(e.textContent)); lines.push(...this.split(all(k, 'coord').map((c, i) => { const a = c.textContent.trim().split(/\s+/); return [+a[0], +a[1], w[i] || 0]; }))); }
      res.push({ name: first(doc, 'name') || base, lines, points, areas });
    }
    return res.filter(r => r.lines.some(l => l.length) || r.points?.length || r.areas?.length);
  },
  msmap: items => '[' + items.filter(i => i.type === 'marker').map(i => `[${i.y}, ${i.x}]`).join(', ') + ']',
  gpx(items, esc) { return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Multisect" xmlns="http://www.topografix.com/GPX/1/1">\n${items.filter(i => i.type === 'marker').map(i => `<wpt lat="${i.y}" lon="${i.x}"><name>${esc(i.name)}</name></wpt>`).join('\n')}\n${items.filter(i => i.type === 'path' && !i.e).map(o => `<trk><name>${esc(o.name)}</name>${o.parts.map(s => { let q = '<trkseg>'; for (let i = 0; i < s.length; i += 3) q += `<trkpt lat="${s[i + 1]}" lon="${s[i]}">${s[i + 2] ? `<time>${new Date(s[i + 2]).toISOString()}</time>` : ''}</trkpt>`; return q + '</trkseg>'; }).join('')}</trk>`).join('\n')}\n</gpx>`; }
};
