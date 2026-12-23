/* Clearing: interface, storage, recording, and map setup. The fog itself is in engine.js. */
'use strict';
{
const $ = id => document.getElementById(id), root = document.documentElement;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ico = n => `<svg class="i"><use href="#${n}"/></svg>`;
const PREVIEW = self !== top || /claude/.test(location.hostname);
const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent), APPMODE = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

/* ---------- settings ---------- */
const S = Object.assign({ units: /^en-(US|LR|GB)/.test(navigator.language) ? 'mi' : 'km', theme: 'auto', fog: 'auto', density: .92, base: 'map', labels: true, trails: false, r: 30, bridge: 500, brush: 38, wake: true, world: 'main', worlds: [{ id: 'main', name: 'My world' }], seen: false, backup: 0, view: null }, (() => { try { return JSON.parse(localStorage.getItem('clearing')) || {}; } catch { return {}; } })());
const save = () => { try { localStorage.setItem('clearing', JSON.stringify(S)); } catch {} };
const mi = () => S.units === 'mi';
const nf = (v, d = 0) => v.toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: 0 });
const num = v => nf(v, v < 10 ? 2 : v < 1000 ? 1 : 0);
const fArea = k => mi() ? num(k * .386102) + ' mi²' : num(k) + ' km²';
const fDist = m => mi() ? num(m / 1609.344) + ' mi' : num(m / 1000) + ' km';
const fShort = m => mi() ? (m < 400 ? nf(m * 3.28084) + ' ft' : num(m / 1609.344) + ' mi') : (m < 1000 ? nf(m) + ' m' : num(m / 1000) + ' km');
const fPct = p => p > 0 && p < 1e-4 ? '<0.0001%' : (p >= 1 ? nf(p, 1) : p > 0 ? p.toLocaleString(undefined, { maximumSignificantDigits: 2 }) : '0') + '%';
const pctH = p => esc(fPct(p));
const fTime = ms => { const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), p = n => String(n).padStart(2, '0'); return h ? `${h}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}` : `${Math.floor(s / 60)}:${p(s % 60)}`; };
const fDate = t => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

/* ---------- storage: one database for each world, one shared database for snapshots ---------- */
const openDB = (name, stores) => new Promise((ok, no) => { const r = indexedDB.open(name, 1); r.onupgradeneeded = () => stores.forEach(([n, o]) => r.result.createObjectStore(n, o)); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
const tx = (db, store, mode, fn) => new Promise((ok, no) => { if (!db) return ok(); const t = db.transaction(store, mode), q = fn(t.objectStore(store)); t.oncomplete = () => ok(q?.result); t.onerror = t.onabort = () => no(t.error); });
let db = null, snaps = null, storageOK = true;
const openWorld = id => openDB('clearing-' + id, [['blocks'], ['ops', { keyPath: 'id' }], ['kv']]);
const saveFail = e => { if (storageOK) toast('The phone did not save your latest change. Export a backup, and then free some storage.'); storageOK = false; console.warn(e); };
const putOp = op => tx(db, 'ops', 'readwrite', s => s.put(op)).catch(saveFail);

const fog = new Fog(); let ops = [], got = {}, atlas = null, viewFog = null, stale = true;
/* Blocks are saved in groups of 16 x 16, so that a large map opens quickly. */
const groupOf = k => { const bx = k % 65536; return (bx >> 4) + ((k - bx) / 65536 >> 4) * 4096; };
async function flush() {
  if (!fog.dirty.size) return; const gs = new Set(), rec = []; atlas.tag(fog, fog.dirty); for (const k of fog.dirty) gs.add(groupOf(k)); fog.dirty.clear();
  for (const g of gs) {
    const gx = g % 4096 * 16, gy = Math.floor(g / 4096) * 16, l = []; for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) { const k = gx + x + (gy + y) * 65536, b = fog.blocks.get(k); if (b) l.push([k, b]); }
    const d = new Uint8Array(l.length * 512); l.forEach((e, i) => d.set(e[1].d, i * 512)); rec.push([g, l.length && { k: l.map(e => e[0]), c: l.map(e => e[1].c), d }]);
  }
  await tx(db, 'blocks', 'readwrite', s => { for (const [g, v] of rec) v ? s.put(v, g) : s.delete(g); }).catch(saveFail);
}
async function loadWorld() {
  db?.close(); fog.clear(); ops = []; got = {}; stale = true; undoStack.length = 0;
  try { db = await openWorld(S.world); } catch (e) { db = null; saveFail(e); return; }
  for (const g of await tx(db, 'blocks', 'readonly', s => s.getAll())) g.k.forEach((k, i) => fog.put(k, g.d.slice(i * 512, i * 512 + 512), g.c[i])); ops = (await tx(db, 'ops', 'readonly', s => s.getAll())).sort((a, b) => a.seq - b.seq);
  got = await tx(db, 'kv', 'readonly', s => s.get('got')) || {};
  const d = await tx(db, 'kv', 'readonly', s => s.get('draft')); // a recording that was interrupted
  if (d) { await tx(db, 'kv', 'readwrite', s => s.delete('draft')); if (d.parts.some(p => p.s.length > 3)) { finishOp(d); await commit(d, true); toast('Your interrupted recording was saved to the journal.'); } }
}
async function rebuild(msg) {
  toast(msg || 'Rebuilding the fog', 2500); await new Promise(r => setTimeout(r, 60));
  const tags = new Map(); for (const [k, b] of fog.blocks) tags.set(k, b.c); fog.clear(); let n = 0;
  for (const op of ops) { fog.apply(op); if (++n % 10 === 0) await new Promise(r => setTimeout(r)); }
  for (const [k, b] of fog.blocks) if (tags.has(k)) b.c = tags.get(k);
  await tx(db, 'blocks', 'readwrite', s => s.clear()).catch(saveFail); fog.dirty.clear(); for (const k of fog.blocks.keys()) fog.dirty.add(k); await flush(); changed();
}

/* An operation is one journal entry: {id, seq, type, name, t, t1, parts:[{e, r, s}], dist, area}. The fog can be rebuilt from them. */
const bounds = op => { let w = 180, s = 90, e = -180, n = -90; for (const p of op.parts || []) for (let i = 0; i < p.s.length; i += 3) { w = Math.min(w, p.s[i]); e = Math.max(e, p.s[i]); s = Math.min(s, p.s[i + 1]); n = Math.max(n, p.s[i + 1]); } for (const k of op.keys || []) { const bx = k % 65536, by = (k - bx) / 65536, x = xLng(bx * 64 + 32), y = yLat(by * 64 + 32); w = Math.min(w, x); e = Math.max(e, x); s = Math.min(s, y); n = Math.max(n, y); } return [[w, s], [e, n]]; };
const lengthOf = parts => { let d = 0; for (const p of parts) if (!p.e) for (let i = 3; i < p.s.length; i += 3) d += hav(p.s[i - 3], p.s[i - 2], p.s[i], p.s[i + 1]); return d; };
async function commit(op, applied) {
  if (!applied) { const a = fog.km2, keep = new Map(); fog.apply(op, keep); op.area = fog.km2 - a; if (op.type !== 'edit') pushUndo({ keep, op }); }
  op.seq ??= Date.now() + ops.length / 1e4; ops.push(op); await putOp(op); await flush(); changed();
}
const undoStack = []; const pushUndo = u => { undoStack.push(u); if (undoStack.length > 30) undoStack.shift(); };
async function undo() {
  const u = undoStack.pop(); if (!u) return; fog.restore(u.keep);
  if (u.part) { u.op.parts.splice(u.op.parts.indexOf(u.part), 1); u.op.area -= u.da; if (u.op.parts.length) await putOp(u.op); else { ops.splice(ops.indexOf(u.op), 1); if (editOp === u.op) editOp = null; await tx(db, 'ops', 'readwrite', s => s.delete(u.op.id)); } }
  else { ops.splice(ops.indexOf(u.op), 1); await tx(db, 'ops', 'readwrite', s => s.delete(u.op.id)); }
  refresh([...u.keep.keys()]); await flush(); changed(); paintUndo();
}

/* ---------- map ---------- */
const mq = matchMedia('(prefers-color-scheme:dark)');
const isDark = () => root.dataset.theme ? root.dataset.theme === 'dark' : mq.matches;
const LOOK = { mist: { fog: [240, 241, 248], shade: [196, 202, 220], rim: [255, 255, 255] }, dusk: { fog: [66, 54, 84], shade: [30, 23, 42], rim: [232, 142, 112] }, ink: { fog: [30, 34, 40], shade: [9, 11, 15], rim: [120, 134, 146] } };
const look = () => ({ ...LOOK[S.fog === 'auto' ? (isDark() ? 'dusk' : 'mist') : S.fog], density: S.density });
const PAL = {
  day: { sea: '#45b5b1', land: '#ffe2ae', wood: '#a6cf84', park: '#bcdc93', sand: '#fff0c4', ice: '#f4fbff', town: '#fbd39c', build: '#eeb987', edge: '#dd9f6c', road: '#ffffff', big: '#ff8b5e', bigE: '#d9613a', rail: '#b88b6d', line: '#a9634a', ink: '#12383b', halo: '#fff6e3', seaInk: '#0c5554' },
  night: { sea: '#17687c', land: '#5b9080', wood: '#4a8a68', park: '#66a480', sand: '#8a9a72', ice: '#b4d0d4', town: '#6b9c8d', build: '#86b0a2', edge: '#3f7468', road: '#d3e8dc', big: '#ff9a70', bigE: '#a8482a', rail: '#3d6a60', line: '#ffc3a3', ink: '#f6faf6', halo: '#1b2f35', seaInk: '#c3eef0' }
};
const FONT = ['ui-rounded, -apple-system, system-ui, sans-serif'];
let map, worldGeo, omt = null, places, me = null, tilesSeen = false;

function styleOf() {
  const c = PAL[isDark() ? 'night' : 'day'], sat = S.base === 'sat', on = !!omt && !sat, z = (...a) => ['interpolate', ['exponential', 1.5], ['zoom'], ...a];
  const v = (id, layer, type, paint, filter, extra) => ({ id, source: 'omt', 'source-layer': layer, type, paint, ...(filter && { filter }), ...extra });
  const cls = (...a) => ['match', ['get', 'class'], a, true, false], round = { layout: { 'line-cap': 'round', 'line-join': 'round' } };
  const name = ['coalesce', ['get', 'name:' + (navigator.language || 'en').slice(0, 2)], ['get', 'name:en'], ['get', 'name']];
  const text = (field, size, extra) => ({ 'text-field': field, 'text-font': FONT, 'text-size': size, 'text-max-width': 8, ...extra }), halo = { 'text-color': c.ink, 'text-halo-color': c.halo, 'text-halo-width': 1.6 };
  const L = [{ id: 'bg', type: 'background', paint: { 'background-color': sat ? '#0b2a3a' : c.sea } }, { id: 'land', type: 'fill', source: 'world', paint: { 'fill-color': sat ? '#33513f' : c.land }, ...(on && { maxzoom: 6 }) }];
  if (sat) L.push({ id: 'sat', type: 'raster', source: 'sat' });
  if (on) L.push(
    { id: 'bg2', type: 'background', minzoom: 6, paint: { 'background-color': c.land } },
    v('ice', 'landcover', 'fill', { 'fill-color': c.ice }, cls('ice')), v('wood', 'landcover', 'fill', { 'fill-color': c.wood, 'fill-opacity': ['interpolate', ['linear'], ['zoom'], 4, .35, 9, .85] }, cls('wood', 'forest')), v('grass', 'landcover', 'fill', { 'fill-color': c.park, 'fill-opacity': .7 }, cls('grass')), v('beach', 'landcover', 'fill', { 'fill-color': c.sand }, cls('sand')),
    v('town', 'landuse', 'fill', { 'fill-color': c.town, 'fill-opacity': .75 }, cls('residential', 'commercial', 'industrial', 'retail')), v('green', 'landuse', 'fill', { 'fill-color': c.park }, cls('cemetery', 'pitch', 'playground', 'stadium')), v('park', 'park', 'fill', { 'fill-color': c.park, 'fill-opacity': .55 }, null, { minzoom: 8 }),
    v('river', 'waterway', 'line', { 'line-color': c.sea, 'line-width': z(6, .5, 12, 1.6, 18, 12) }, null, round), v('water', 'water', 'fill', { 'fill-color': c.sea }, ['!=', ['get', 'brunnel'], 'tunnel']),
    v('runway', 'aeroway', 'line', { 'line-color': c.road, 'line-width': z(10, 1, 16, 26) }, cls('runway')),
    v('build', 'building', 'fill', { 'fill-color': c.build, 'fill-outline-color': c.edge, 'fill-opacity': ['interpolate', ['linear'], ['zoom'], 13, 0, 14.5, 1] }, null, { minzoom: 13 }),
    v('path', 'transportation', 'line', { 'line-color': c.edge, 'line-width': z(13, .6, 18, 4), 'line-dasharray': [1.5, 1.2] }, cls('path', 'track'), { minzoom: 13 }),
    v('rail', 'transportation', 'line', { 'line-color': c.rail, 'line-width': z(9, .5, 18, 3) }, cls('rail', 'transit'), { minzoom: 9 }),
    v('minorE', 'transportation', 'line', { 'line-color': c.edge, 'line-width': z(12, 1, 18, 21) }, cls('minor', 'service'), { ...round, minzoom: 12.5 }), v('midE', 'transportation', 'line', { 'line-color': c.edge, 'line-width': z(8, .8, 12, 3, 18, 28) }, cls('secondary', 'tertiary'), { ...round, minzoom: 8 }), v('bigE', 'transportation', 'line', { 'line-color': c.bigE, 'line-width': z(5, .8, 12, 5, 18, 34) }, cls('motorway', 'trunk', 'primary'), { ...round, minzoom: 5 }),
    v('minor', 'transportation', 'line', { 'line-color': c.road, 'line-width': z(12, .4, 18, 17) }, cls('minor', 'service'), { ...round, minzoom: 12.5 }), v('mid', 'transportation', 'line', { 'line-color': c.road, 'line-width': z(8, .4, 12, 2, 18, 24) }, cls('secondary', 'tertiary'), { ...round, minzoom: 8 }), v('big', 'transportation', 'line', { 'line-color': c.big, 'line-width': z(5, .5, 12, 3.4, 18, 29) }, cls('motorway', 'trunk', 'primary'), { ...round, minzoom: 5 }),
    v('state', 'boundary', 'line', { 'line-color': c.line, 'line-opacity': .5, 'line-width': .8, 'line-dasharray': [3, 2] }, ['all', ['==', ['get', 'admin_level'], 4], ['!=', ['get', 'maritime'], 1]], { minzoom: 4 }));
  L.push({ id: 'border', type: 'line', source: 'world', paint: { 'line-color': sat ? '#ffffff' : c.line, 'line-width': z(1, .5, 6, 1.4), 'line-opacity': .7 }, ...(on && { maxzoom: 6 }) });
  if (on) L.push(v('border2', 'boundary', 'line', { 'line-color': c.line, 'line-width': 1.6 }, ['all', ['==', ['get', 'admin_level'], 2], ['!=', ['get', 'maritime'], 1]], { minzoom: 6 }));
  const lab = [
    { id: 'l-city', type: 'symbol', source: 'cities', minzoom: 3.2, ...(on && { maxzoom: 7 }), layout: text(['get', 'n'], ['interpolate', ['linear'], ['zoom'], 3, 11, 8, ['match', ['get', 'b'], 1, 17, 13]], { 'symbol-sort-key': ['get', 'i'], 'text-padding': 8 }), paint: halo },
    { id: 'l-country', type: 'symbol', source: 'labels', minzoom: 1.4, maxzoom: 7, layout: text(['get', 'n'], ['interpolate', ['linear'], ['zoom'], 1.5, 11, 5, 19], { 'symbol-sort-key': ['get', 'r'], 'text-padding': 4 }), paint: { ...halo, 'text-halo-width': 2 }, filter: ['<=', ['get', 'r'], ['+', 2, ['zoom']]] }];
  const roads = on ? [v('l-road', 'transportation_name', 'symbol', halo, null, { minzoom: 13, layout: { ...text(name, z(13, 11, 18, 15)), 'symbol-placement': 'line' } }), v('l-water', 'water_name', 'symbol', { 'text-color': c.seaInk, 'text-halo-color': c.sea, 'text-halo-width': 1 }, null, { minzoom: 4, layout: text(name, 13) }), v('l-park', 'poi', 'symbol', halo, ['all', cls('park', 'museum', 'attraction', 'castle', 'stadium', 'zoo', 'railway'), ['<=', ['get', 'rank'], 25]], { minzoom: 14.5, layout: text(name, 12) }), v('l-place', 'place', 'symbol', halo, cls('city', 'town', 'village', 'suburb', 'neighbourhood', 'hamlet', 'quarter'), { minzoom: 7, layout: text(name, ['interpolate', ['linear'], ['zoom'], 7, ['match', ['get', 'class'], 'city', 15, 12], 14, ['match', ['get', 'class'], 'city', 24, 'town', 19, 14]], { 'symbol-sort-key': ['get', 'rank'] }) })] : [];
  const fogL = { id: 'fog', type: 'raster', source: 'fog', paint: { 'raster-fade-duration': 0, 'raster-resampling': 'linear' } };
  const over = [
    { id: 'trails', type: 'line', source: 'trails', layout: { 'line-cap': 'round', 'line-join': 'round', visibility: S.trails ? 'visible' : 'none' }, paint: { 'line-color': '#e8431f', 'line-width': z(2, 1, 12, 2.5, 18, 5), 'line-opacity': .8 } },
    { id: 'focusE', type: 'line', source: 'focus', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#fff', 'line-width': 7 } }, { id: 'focus', type: 'line', source: 'focus', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#e8431f', 'line-width': 4 } },
    { id: 'focusP', type: 'circle', source: 'focus', filter: ['==', ['geometry-type'], 'Point'], paint: { 'circle-radius': 6, 'circle-color': '#e8431f', 'circle-stroke-color': '#fff', 'circle-stroke-width': 2.5 } }];
  const empty = { type: 'geojson', data: { type: 'FeatureCollection', features: [] } };
  return {
    version: 8, projection: { type: 'globe' }, sky: { 'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, .9, 5, .5, 7, 0] },
    sources: {
      world: { type: 'geojson', data: worldGeo, attribution: 'Natural Earth' }, labels: { type: 'geojson', data: places.labels }, cities: { type: 'geojson', data: places.cities },
      ...(on && { omt }), ...(sat && { sat: { type: 'raster', tileSize: 256, maxzoom: 14, tiles: ['https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2020_3857/default/g/{z}/{y}/{x}.jpg'], attribution: '<a href="https://s2maps.eu">Sentinel-2 cloudless</a> by EOX (contains modified Copernicus Sentinel data 2020)' } }),
      fog: { type: 'raster', tiles: ['fog://{z}/{x}/{y}'], tileSize: 256, maxzoom: 16 }, trails: { ...empty, data: S.trails ? trailData() : empty.data }, focus: { ...empty, data: focus }
    },
    layers: [...L, ...(S.labels ? [fogL, ...over, ...roads, ...lab] : [...roads, ...lab, fogL, ...over])]
  };
}
let focus = { type: 'FeatureCollection', features: [] };
const feat = (op, all) => (op.parts || []).filter(p => !p.e && (all || op.type !== 'edit')).map(p => { const c = []; for (let i = 0; i < p.s.length; i += 3) c.push([p.s[i], p.s[i + 1]]); return { type: 'Feature', properties: {}, geometry: c.length > 1 ? { type: 'LineString', coordinates: c } : { type: 'Point', coordinates: c[0] } }; });
const trailData = () => ({ type: 'FeatureCollection', features: ops.flatMap(o => feat(o)).filter(f => f.geometry.type === 'LineString') });
const setFocus = f => { focus = { type: 'FeatureCollection', features: f }; map.getSource('focus')?.setData(focus); };
const restyle = () => { root.classList.toggle('night', isDark()); map.setStyle(styleOf(), { diff: false }); };

let part = false;
function refresh(keys) { // redraw only the fog tiles that contain changed blocks
  if (!map?.getSource('fog')) return; if (!keys || keys.length > 400) { map.refreshTiles('fog'); return; }
  const seen = new Set(), list = [];
  for (const k of keys) { const bx = k % 65536, by = (k - bx) / 65536; for (let z = 0; z <= 16; z++) { const s = 22 - z, p = z >= 14 ? 8 >> (z - 14) : 8 << (14 - z), m = (1 << z) - 1; for (let y = Math.max(0, by * 64 - p >> s); y <= Math.min(m, by * 64 + 63 + p >> s); y++) for (let x = Math.max(0, bx * 64 - p >> s); x <= Math.min(m, bx * 64 + 63 + p >> s); x++) { const id = z + '/' + x + '/' + y; if (!seen.has(id)) { seen.add(id); list.push({ z, x, y }); } } } }
  map.refreshTiles('fog', list); part = true;
}
function initMap() {
  maplibregl.addProtocol('fog', async ({ url }) => { const [z, x, y] = url.slice(6).split('/').map(Number); return { data: await fogTile(viewFog || fog, z, x, y, look()) }; });
  const v = S.view || { center: [12, 36], zoom: 1.6 };
  map = new maplibregl.Map({ container: 'map', style: styleOf(), center: v.center, zoom: v.zoom, minZoom: .6, maxZoom: 19, attributionControl: false, dragRotate: true, pitchWithRotate: false, maxPitch: 60, fadeDuration: 150 });
  map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-left');
  map.on('load', () => document.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show'));
  map.on('moveend', () => { const c = map.getCenter(); S.view = { center: [+c.lng.toFixed(5), +c.lat.toFixed(5)], zoom: +map.getZoom().toFixed(2) }; save(); if (part && !drawing) { part = false; map.refreshTiles('fog'); } });
  map.on('dragstart', () => follow(false)); map.on('error', e => console.warn(e.error?.message || e));
  map.on('zoom', sizeUI);
}
async function online() { // use street tiles when the tile service, or the offline copy of its index, is available
  if (omt || PREVIEW) return;
  try { const r = await fetch('https://tiles.openfreemap.org/planet', { signal: AbortSignal.timeout?.(12000) }), j = await r.json(); omt = { type: 'vector', tiles: j.tiles, maxzoom: j.maxzoom, attribution: j.attribution }; if (S.base !== 'sat') restyle(); } catch { /* the bundled world map stays in place */ }
}

/* ---------- location and recording ---------- */
let watch = 0, marker, following = false, rec = null, wake = null, heading = null;
function follow(v) { following = v; $('locate').classList.toggle('on', v); }
function geoFail(e) {
  if (e?.code === 3 && me) return; // no movement, so there is no new position
  $('locate').classList.remove('on');
  const m = PREVIEW ? 'This preview cannot use your location. The installed app can.' : e?.code === 1 ? 'Location access is off. Open Settings, then Privacy & Security, then Location Services, then Safari Websites, and choose “While Using the App”.' : 'Your location is not available yet. Move to an open area, and keep the app open.';
  toast(m, 7000); if (e?.code === 1 || PREVIEW) { navigator.geolocation?.clearWatch(watch); watch = 0; if (rec && rec.dist < 1) stopRec(true); }
}
function startWatch() { if (watch) return true; if (!navigator.geolocation || PREVIEW) { geoFail(); return false; } watch = navigator.geolocation.watchPosition(onPos, geoFail, { enableHighAccuracy: true, maximumAge: 1000, timeout: 30000 }); return true; }
function compass() {
  if (heading !== null || !window.DeviceOrientationEvent) return; heading = 0;
  const on = e => { const h = e.webkitCompassHeading; if (h >= 0 && marker) { heading = h; marker.getElement().style.setProperty('--h', h - map.getBearing() + 'deg'); marker.getElement().firstChild.hidden = false; } };
  const add = () => addEventListener('deviceorientation', on);
  if (DeviceOrientationEvent.requestPermission) DeviceOrientationEvent.requestPermission().then(r => r === 'granted' && add()).catch(() => {}); else add();
}
function onPos(p) {
  const { longitude: x, latitude: y, accuracy: a, speed: v } = p.coords, t = p.timestamp || Date.now(), first = !me; me = { x, y, a, t };
  if (!marker) { const e = document.createElement('div'); e.className = 'me'; e.innerHTML = '<i hidden></i>'; marker = new maplibregl.Marker({ element: e }).setLngLat([x, y]).addTo(map); }
  marker.setLngLat([x, y]); marker.getElement().classList.toggle('old', a > 65);
  if (following) first || map.getZoom() < 12 ? map.flyTo({ center: [x, y], zoom: Math.max(15.5, map.getZoom()), duration: 1800 }) : map.easeTo({ center: [x, y], duration: 700 });
  if (!rec || rec.paused) return;
  if (a > 65) { rec.note = `Waiting for a more accurate position. The current accuracy is ${fShort(a)}.`; return hud(); } rec.note = '';
  const q = rec.last; if (q) {
    const d = hav(q[0], q[1], x, y), dt = (t - q[2]) / 1000; if (dt <= 0 || d < Math.max(4, a * .2) || d / dt > 340) { rec.speed = d < 4 ? 0 : rec.speed; return hud(); }
    const gap = dt > 20 && d > S.bridge; rec.speed = v >= 0 && v !== null ? v : d / dt; if (gap) { rec.op.parts.push({ e: 0, r: S.r, s: [] }); rec.note = 'The app was not active for part of the journey, so that part is still under fog.'; } else rec.dist += d;
  }
  const s = rec.op.parts.at(-1).s; s.push(+x.toFixed(6), +y.toFixed(6), Math.round(t)); rec.last = [x, y, t]; rec.op.t1 = t;
  const before = fog.km2, keep = new Map(), n = s.length / 3; fog.stroke(s, S.r, 0, keep, Math.max(0, n - 2), n - 1); rec.area += fog.km2 - before; stale = true;
  if (fog.km2 !== before) { const ks = [...keep.keys()]; refresh(ks); atlas.tag(fog, ks); paintTop(); } hud();
}
async function wakeLock(on) { try { if (on && S.wake && navigator.wakeLock && !wake) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => wake = null); } else if (!on && wake) { await wake.release(); wake = null; } } catch { wake = null; } }
function draft() { if (rec) { const o = { ...rec.op, dist: rec.dist, area: rec.area }; tx(db, 'kv', 'readwrite', s => s.put(o, 'draft')).catch(saveFail); flush(); } }
function startRec() {
  if (!startWatch()) return; compass(); const t = Date.now();
  rec = { op: { id: uid(), type: 'gps', t, t1: t, parts: [{ e: 0, r: S.r, s: [] }] }, dist: 0, area: 0, speed: 0, base: 0, since: t, note: 'Looking for your position.', tick: 0 };
  rec.tick = setInterval(() => { hud(); if (++rec.n % 10 === 0) draft(); }, 1000); rec.n = 0; follow(true); wakeLock(true); mode('rec');
  if (IOS && !APPMODE) toast('You are recording in Safari. The Home Screen app stores its data separately, so install the app first if you plan to use it.', 8000);
}
const recTime = () => rec.base + (rec.paused ? 0 : Date.now() - rec.since);
function hud() {
  if (!rec) return; const k = mi() ? 2.23694 : 3.6; $('hT').textContent = fTime(recTime()); $('hD').textContent = num(rec.dist / (mi() ? 1609.344 : 1000)); $('hDu').textContent = mi() ? 'miles' : 'km';
  $('hS').textContent = rec.paused ? '0' : nf(rec.speed * k, rec.speed * k < 10 ? 1 : 0); $('hSu').textContent = mi() ? 'mph' : 'km/h'; $('hA').textContent = num(rec.area * (mi() ? .386102 : 1)); $('hAu').textContent = mi() ? 'new mi²' : 'new km²';
  $('hN').textContent = rec.note; $('hN').hidden = !rec.note; $('pD').textContent = fDist(rec.dist); $('pT').textContent = fTime(recTime());
}
function pause() { if (rec.paused) { rec.paused = false; rec.since = Date.now(); rec.op.parts.push({ e: 0, r: S.r, s: [] }); rec.last = null; } else { rec.base = recTime(); rec.paused = true; rec.speed = 0; draft(); } $('pause').textContent = rec.paused ? 'Resume' : 'Pause'; hud(); }
function finishOp(op) {
  op.parts = op.parts.filter(p => p.s.length); op.dist ??= lengthOf(op.parts); const p = op.parts[0]?.s, hr = new Date(op.t).getHours(), v = op.dist / Math.max(1, (op.t1 - op.t) / 1000), city = p && atlas.nearestCity(p[0], p[1]);
  op.name = `${hr < 5 ? 'Night' : hr < 12 ? 'Morning' : hr < 17 ? 'Afternoon' : 'Evening'} ${v < 2.4 ? 'walk' : v < 8 ? 'ride' : v < 70 ? 'drive' : 'flight'}${city ? ' near ' + city[0] : ''}`;
}
async function stopRec(discard) {
  const r = rec; if (!r) return; clearInterval(r.tick); rec = null; wakeLock(false); mode(''); $('pause').textContent = 'Pause'; r.op.dist = r.dist; r.op.area = r.area; r.op.dur = r.base + (r.paused ? 0 : Date.now() - r.since);
  await tx(db, 'kv', 'readwrite', s => s.delete('draft')).catch(saveFail);
  if (!r.op.parts.some(p => p.s.length)) { if (!discard) toast('No positions were recorded, so nothing was saved.'); return; }
  finishOp(r.op); await commit(r.op, true); toast(`Saved “${r.op.name}”. You cleared ${fArea(r.area)} of new ground.`);
}
document.addEventListener('visibilitychange', () => { if (document.hidden) { if (rec) draft(); else flush(); } else if (rec) wakeLock(true); });
addEventListener('pagehide', () => draft());

/* ---------- editing ---------- */
let tool = 'brush', drawing = null, editOp = null, routePts = [];
const TOOLS = [['brush', 'Clear', 'brush'], ['erase', 'Add fog', 'erase'], ['route', 'Route', 'route'], ['move', 'Move map', 'hand']];
const brushM = () => Math.min(tool === 'route' ? 500 : 12000, Math.round(20 * Math.pow(600, S.brush / 100))); // long routes stay narrow to limit storage
const pxPerM = () => { const c = map.getCenter(), a = map.project(c), b = map.project([c.lng, c.lat + .001 * (c.lat > 80 ? -1 : 1)]); return Math.hypot(a.x - b.x, a.y - b.y) / 111.32; };
function sizeUI() { if ($('edit').hidden) return; $('sizeOut').textContent = fShort(brushM() * 2); $('size').value = S.brush; }
function setTool(t) {
  tool = t; if (t !== 'route' && routePts.length) { routePts = []; setFocus([]); }
  $('tools').innerHTML = TOOLS.map(([k, n, i]) => `<button class="${k === t ? 'on' : ''}" data-act="tool" data-v="${k}" aria-pressed="${k === t}">${ico(i)}${n}</button>`).join('');
  $('editNote').textContent = { brush: 'Drag one finger over places that you have visited. Pinch with two fingers to zoom.', erase: 'Drag one finger to cover an area with fog again.', route: 'Tap each stop in order. The app joins the stops along the shortest path over the globe.', move: 'Drag the map to another place, and then choose a tool.' }[t];
  $('sizeRow').hidden = t === 'move'; const paint = t === 'brush' || t === 'erase'; map.dragPan[paint ? 'disable' : 'enable'](); sizeUI(); paintUndo();
}
function paintUndo() { $('undo').disabled = tool === 'route' ? !routePts.length : !undoStack.length; $('editDone').textContent = tool === 'route' && routePts.length > 1 ? 'Save route' : 'Done'; }
function startEdit() { mode('edit'); editOp = null; undoStack.length = 0; setTool('brush'); sizeUI(); const z = map.getZoom(); if (z < 5) toast('Zoom in to a region first, because the brush is small at this scale.', 4500); }
async function endEdit() {
  if (tool === 'route' && routePts.length > 1) { await saveRoute(); return; }
  map.dragPan.enable(); setFocus([]); routePts = []; const o = editOp; editOp = null; mode('');
  if (o && o.parts.length) { await putOp(o); changed(); }
}
async function saveRoute() {
  const s = []; for (let i = 1; i < routePts.length; i++) greatCircle(routePts[i - 1], routePts[i]).forEach((p, j) => { if (j || i === 1) s.push(+p[0].toFixed(5), +p[1].toFixed(5), 0); });
  const n = p => atlas.nearestCity(p[0], p[1], 120)?.[0], a = n(routePts[0]), b = n(routePts.at(-1)), op = { id: uid(), type: 'route', t: Date.now(), name: a && b && a !== b ? `${a} to ${b}` : a ? `Route near ${a}` : 'Drawn route', parts: [{ e: 0, r: brushM(), s }] };
  op.dist = lengthOf(op.parts); routePts = []; setFocus([]); await commit(op); refresh(); paintUndo(); toast(`Saved “${op.name}” (${fDist(op.dist)}).`);
}
function brushAt(pt) {
  const g = map.unproject(pt), s = drawing.part.s; s.push(+g.lng.toFixed(6), +g.lat.toFixed(6), 0); const n = s.length / 3; fog.stroke(s, drawing.part.r, drawing.part.e, drawing.keep, Math.max(0, n - 2), n - 1);
  const d = drawing.part.r * pxPerM() * 2; Object.assign($('cursor').style, { left: pt.x + 'px', top: pt.y + 'px', width: d + 'px', height: d + 'px' }); $('cursor').hidden = d < 6;
  if (!drawing.raf) drawing.raf = setTimeout(() => { if (drawing) { drawing.raf = 0; refresh([...drawing.keep.keys()]); paintTop(); } }, 90);
}
function drawStart(e) { if ($('edit').hidden || (tool !== 'brush' && tool !== 'erase')) return; if (e.points && e.points.length > 1) return drawCancel(); drawing = { part: { e: tool === 'erase' ? 1 : 0, r: brushM(), s: [] }, keep: new Map(), a: fog.km2 }; brushAt(e.point); }
function drawMove(e) { if (!drawing) return; if (e.points && e.points.length > 1) return drawCancel(); brushAt(e.point); }
function drawCancel() { if (!drawing) return; const k = drawing.keep; clearTimeout(drawing.raf); fog.restore(k); drawing = null; $('cursor').hidden = true; refresh([...k.keys()]); paintTop(); }
function drawEnd() {
  if (!drawing) return; const d = drawing; clearTimeout(d.raf); drawing = null; $('cursor').hidden = true;
  if (!editOp) { editOp = { id: uid(), seq: Date.now(), type: 'edit', t: Date.now(), name: 'Map edit', parts: [], dist: 0, area: 0 }; ops.push(editOp); }
  const da = fog.km2 - d.a; editOp.parts.push(d.part); editOp.area += da; const c = atlas.nearestCity(d.part.s[0], d.part.s[1], 80); if (c) editOp.name = 'Map edit near ' + c[0];
  pushUndo({ keep: d.keep, op: editOp, part: d.part, da }); refresh([...d.keep.keys()]); putOp(editOp); flush(); changed(); paintUndo();
}

/* ---------- time machine ---------- */
let ev = [], evAt = 0, playing = 0;
function startTime() {
  ev = []; for (const op of ops) { if (op.keys) ev.push({ t: op.t, op }); for (const p of op.parts || []) { const n = p.s.length / 3, k = Math.max(1, Math.ceil(n / 400)) * 8; if (n === 1) ev.push({ t: p.s[2] || op.t, p, a: 0, b: 0 }); for (let i = 0; i < n - 1; i += k) ev.push({ t: p.s[i * 3 + 2] || op.t, p, a: i, b: Math.min(n - 1, i + k) }); } }
  if (!ev.length) return toast('The time machine needs at least one journey. Record, import, or paint one first.');
  ev.sort((a, b) => a.t - b.t); mode('time'); viewFog = new Fog(); evAt = 0; seek(1); $('tSlide').value = 1000;
}
function seek(f) {
  const to = Math.round(f * ev.length); if (to < evAt) { viewFog.clear(); evAt = 0; }
  for (; evAt < to; evAt++) { const e = ev[evAt]; e.op ? viewFog.merge(e.op.keys, e.op.data) : viewFog.stroke(e.p.s, e.p.r, e.p.e, null, e.a, e.b); }
  $('tLabel').textContent = evAt ? fDate(ev[evAt - 1].t) : 'Before your first journey'; $('tArea').textContent = fArea(viewFog.km2); refresh();
}
function play() {
  if (playing) { clearInterval(playing); playing = 0; $('tPlay').textContent = 'Play'; return; }
  $('tPlay').textContent = 'Stop'; let f = +$('tSlide').value / 1000; if (f >= 1) f = 0;
  playing = setInterval(() => { f = Math.min(1, f + .012); $('tSlide').value = f * 1000; seek(f); if (f >= 1) play(); }, 120);
}
function endTime() { if (playing) play(); viewFog = null; ev = []; mode(''); refresh(); }

/* ---------- statistics, levels, badges ---------- */
const EARTH = 510072000, level = k => Math.floor(Math.pow(4 * k, .42) + 1e-9) + 1, need = l => Math.pow(l - 1, 1 / .42) / 4;
const local2 = t => t.replace(/([\d,]+) km(²?)/, (m, n, q) => { const v = +n.replace(/,/g, ''); return q ? fArea(v) : fDist(v * 1000); });
const RANK = [[1, 'Doorstep scout'], [5, 'Street reader'], [10, 'Path finder'], [18, 'Town surveyor'], [28, 'Region ranger'], [42, 'Border crosser'], [60, 'Continental'], [90, 'Fog breaker'], [130, 'World unveiler']];
let st = null;
function stats() {
  if (st && !stale) return st; atlas.tag(fog); const by = new Map(); let sea = 0;
  for (const [k, b] of fog.blocks) { const a = b.n * cellKm2(Math.floor(k / 65536)); if (b.c >= 0) by.set(b.c, (by.get(b.c) || 0) + a); else sea += a; }
  const countries = [...by].map(([i, a]) => { const p = worldGeo.features[i].properties; return { i, n: p.n, k: p.k, a, pct: Math.min(100, a / p.km * 100), l: p.l }; }).sort((a, b) => b.a - a.a);
  const cities = atlas.cities.filter(c => { const cx = lngX(c[1]), cy = latY(c[2]), bx = cx >> 6, by2 = cy >> 6, r = Math.ceil(2500 / (CELL * 64 * Math.cos(c[2] * RAD))); if (!fog.sup.has(((bx - r) >> 6) + ((by2 - r) >> 6) * 1024) && !fog.sup.has(((bx + r) >> 6) + ((by2 + r) >> 6) * 1024) && !fog.sup.has(((bx - r) >> 6) + ((by2 + r) >> 6) * 1024) && !fog.sup.has(((bx + r) >> 6) + ((by2 - r) >> 6) * 1024)) return false; for (let y = -r; y <= r; y++) for (let x = -r; x <= r; x++) if (x * x + y * y <= r * r && fog.blocks.has(bx + x + (by2 + y) * 65536)) return true; return false; });
  const moves = ops.filter(o => o.type !== 'edit'), dist = moves.reduce((s, o) => s + (o.dist || 0), 0), days = new Set(), months = {}, dk = t => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
  for (const o of ops) { if (o.type === 'gps') days.add(dk(o.t)); const d = new Date(o.t), m = d.getFullYear() * 12 + d.getMonth(); months[m] = (months[m] || 0) + Math.max(0, o.area || 0); }
  let streak = 0, best = 0, run = 0, prev = 0; for (const d of [...days].sort((a, b) => a - b)) { run = prev && Math.round((d - prev) / 864e5) === 1 ? run + 1 : 1; best = Math.max(best, run); prev = d; } if (prev && Math.round((dk(Date.now()) - prev) / 864e5) <= 1) streak = run;
  const lv = level(fog.km2); stale = false;
  return st = { km2: fog.km2, sea, countries, cities, caps: cities.filter(c => c[5]).length, conts: new Set(countries.map(c => c.k).filter(k => !/seas/.test(k))).size, dist, days: days.size, streak, best, months, lv, rank: RANK.filter(r => r[0] <= lv).at(-1)[1], long: moves.reduce((m, o) => Math.max(m, o.dist || 0), 0), n: moves.length };
}
const B = [
  ['First light', 'Clear your first area', 'sun', s => s.km2, 1e-6], ['Neighbourhood', 'Clear 1 km²', 'walk', s => s.km2, 1], ['Whole town', 'Clear 25 km²', 'city', s => s.km2, 25], ['Wide horizon', 'Clear 250 km²', 'sun', s => s.km2, 250], ['Weather maker', 'Clear 2,500 km²', 'cloud', s => s.km2, 2500], ['Clear skies', 'Clear 25,000 km²', 'cloud', s => s.km2, 25000],
  ['Day trip', 'Travel 50 km in one journey', 'route', s => s.long, 5e4], ['Long haul', 'Travel 1,000 km in one journey', 'plane', s => s.long, 1e6], ['Around the world', 'Travel 40,075 km in total', 'globe', s => s.dist, 40075000], ['To the Moon', 'Travel 384,400 km in total', 'plane', s => s.dist, 3844e5],
  ['Border stamp', 'Reach 2 countries', 'flag', s => s.countries.length, 2], ['Ten flags', 'Reach 10 countries', 'flag', s => s.countries.length, 10], ['Fifty flags', 'Reach 50 countries', 'flag', s => s.countries.length, 50], ['Two continents', 'Reach 2 continents', 'globe', s => s.conts, 2], ['Five continents', 'Reach 5 continents', 'globe', s => s.conts, 5],
  ['City lights', 'Reach 10 cities', 'city', s => s.cities.length, 10], ['Hundred cities', 'Reach 100 cities', 'city', s => s.cities.length, 100], ['Head of state', 'Reach 5 capitals', 'flag', s => s.caps, 5], ['Open water', 'Clear 10 km² of sea', 'route', s => s.sea, 10],
  ['Getting out', 'Record on 7 different days', 'walk', s => s.days, 7], ['Seven in a row', 'Record on 7 days in a row', 'fire', s => s.best, 7], ['Thirty in a row', 'Record on 30 days in a row', 'fire', s => s.best, 30], ['Storyteller', 'Save 25 journeys', 'book', s => s.n, 25], ['Archivist', 'Save 100 journeys', 'book', s => s.n, 100]];
function changed() {
  stale = true; const s = stats(); let news = []; for (const b of B) if (b[3](s) >= b[4] && !got[b[0]]) { got[b[0]] = Date.now(); news.push(b[0]); }
  if (news.length) { tx(db, 'kv', 'readwrite', q => q.put(got, 'got')).catch(saveFail); toast(news.length > 2 ? `You earned ${news.length} new badges.` : `You earned the ${news.map(n => `“${n}”`).join(' and ')} badge${news.length > 1 ? 's' : ''}.`, 4500); }
  paintTop(); if (S.trails) map?.getSource('trails')?.setData(trailData());
}
const ring = (l, p, sz, w, c1, c2) => `<svg viewBox="0 0 ${sz} ${sz}"><circle cx="${sz / 2}" cy="${sz / 2}" r="${sz / 2 - w}" fill="none" stroke="${c1}" stroke-width="${w}"/><circle cx="${sz / 2}" cy="${sz / 2}" r="${sz / 2 - w}" fill="none" stroke="${c2}" stroke-width="${w}" stroke-linecap="round" pathLength="100" stroke-dasharray="${Math.max(2, p * 100)} 100"/></svg>${l}`;
const prog = k => { const l = level(k), a = need(l), b = need(l + 1); return [l, (k - a) / (b - a), b]; };
function paintTop() { const [l, p] = prog(fog.km2); $('ring').innerHTML = ring(l, p, 42, 4, 'var(--soft)', 'var(--go)'); $('area').textContent = fArea(fog.km2); $('pct').textContent = fPct(fog.km2 / EARTH * 100) + ' of Earth'; }

/* ---------- sheets ---------- */
let sheetName = '';
function sheet(title, html, name = '') { sheetName = name; $('sheetT').textContent = title; $('body').innerHTML = html; $('body').scrollTop = 0; $('toast').textContent = ''; $('sheet').style.transform = ''; $('sheet').classList.add('open'); $('veil').classList.add('open'); }
function closeSheet() { $('sheet').classList.remove('open'); $('sheet').style.transform = ''; $('veil').classList.remove('open'); document.activeElement?.blur(); sheetName = ''; if (!S.seen) { S.seen = true; save(); } }
function mode(m) { for (const k of ['hud', 'edit', 'time']) $(k).hidden = k !== { rec: 'hud' }[m] && k !== m; const d = m === 'edit' || m === 'time'; $('dock').hidden = !!d; $('rec').hidden = false; root.classList.toggle('busy', !!m); $('rec').innerHTML = m === 'rec' ? ico('walk') + 'Active' : ico('walk') + 'Explore'; }
const TYPE = { gps: 'walk', import: 'file-in', route: 'route', edit: 'brush', bitmap: 'cloud' };

const V = {
  stats() {
    const s = stats(), [l, p, nxt] = prog(s.km2), top = s.countries.slice(0, 40), now = new Date(), M = [...Array(8)].map((_, i) => { const d = new Date(now.getFullYear(), now.getMonth() - 7 + i, 1); return [d, s.months[d.getFullYear() * 12 + d.getMonth()] || 0]; }), mx = Math.max(...M.map(m => m[1]), 1e-9), ct = [...new Set(worldGeo.features.map(f => f.properties.k))].filter(k => !/seas/.test(k)).map(k => { const total = worldGeo.features.filter(f => f.properties.k === k).length, n = s.countries.filter(c => c.k === k).length; return [k, n, total]; }).sort((a, b) => b[1] / b[2] - a[1] / a[2]);
    sheet('Progress', `<div class="big"><span class="ring">${ring(l, p, 104, 9, '#ffffff40', 'currentColor')}</span><div><b>${fArea(s.km2)}</b><p>${esc(s.rank)}. Level ${l + 1} starts at ${fArea(nxt)}.</p></div></div>
    <div class="tiles"><div><b>${pctH(s.km2 / EARTH * 100)}</b>of Earth's surface</div><div><b>${fDist(s.dist)}</b>travelled</div><div><b>${s.countries.length}</b>countries and territories</div><div><b>${s.cities.length}</b>cities, including ${s.caps} capitals</div><div><b>${s.streak}</b>day streak now, best ${s.best}</div><div><b>${s.n}</b>journeys in the journal</div></div>
    <p class="row" style="margin:18px 0 0"><button class="btn s w" data-act="share">Share picture</button><button class="btn w" data-act="badges">Badges ${Object.keys(got).length}/${B.length}</button></p>
    <h3>New area by month</h3><div class="months" style="height:140px">${M.map(m => `<div><span>${m[1] ? num(m[1] * (mi() ? .386102 : 1)) : ''}</span><i style="height:${m[1] / mx * 78}px"></i>${m[0].toLocaleDateString(undefined, { month: 'short' })}</div>`).join('')}</div>
    <h3>Countries</h3>${top.length ? `<div class="bars">${top.map(c => `<button data-act="fly" data-x="${c.l[0]}" data-y="${c.l[1]}" data-z="4"><b>${esc(c.n)}</b><small>${pctH(c.pct)}, ${fArea(c.a)}</small><i style="--w:${Math.pow(c.pct / 100, .5) * 100}%"></i></button>`).join('')}</div><p class="note">The bars use a square root scale, so that small percentages stay visible.</p>` : '<p class="note">Each country appears here after you clear part of it.</p>'}
    <h3>Continents</h3><div class="bars">${ct.map(([k, n, t]) => `<div><b>${esc(k)}</b><small>${n} of ${t}</small><i style="--w:${n / t * 100}%"></i></div>`).join('')}</div>`, 'stats');
  },
  badges() { const s = stats(); sheet('Badges', `<p class="note">You have earned ${Object.keys(got).length} of ${B.length}.</p><div class="badges">${B.map(b => { const g = got[b[0]], p = Math.min(1, b[3](s) / b[4]); return `<div><span class="medal ${g ? 'got' : ''}">${ico(b[2])}</span><b>${b[0]}</b>${local2(b[1])}<br>${g ? fDate(g) : Math.floor(p * 100) + '% complete'}</div>`; }).join('')}</div>`); },
  journal() {
    const l = [...ops].sort((a, b) => b.t - a.t);
    sheet('Journal', `<div class="row"><button class="btn s w" data-act="import">${ico('file-in')}Import</button><button class="btn w" data-act="gpx" ${l.some(o => o.parts?.length) ? '' : 'disabled'}>${ico('file-out')}Export GPX</button></div><p class="note">You can import GPX, KML, KMZ, GeoJSON, Google Timeline, a Fog of World sync folder as a .zip file, or a Clearing backup.</p>
    ${l.length ? l.slice(0, 300).map(o => `<button class="item" data-act="op" data-id="${o.id}"><span>${ico(o.dist > 6e5 ? 'plane' : TYPE[o.type] || 'route')}</span><span><b>${esc(o.name)}</b><small>${fDate(o.t)}${o.dist ? ', ' + fDist(o.dist) : ''}</small></span><small>${o.area >= 0 ? '+' : '−'}${fArea(Math.abs(o.area || 0))}</small></button>`).join('') : '<div class="empty"><b>No journeys yet</b>Press Explore to record one, or import your past journeys.</div>'}${l.length > 300 ? `<p class="note">This list shows the newest 300 of ${l.length} entries.</p>` : ''}`, 'journal');
  },
  op(id) {
    const o = ops.find(x => x.id === id); if (!o) return; const b = bounds(o); if (b[0][0] <= b[1][0]) { map.fitBounds(b, { padding: { top: 120, bottom: 420, left: 50, right: 50 }, maxZoom: 16, duration: 1400 }); setFocus(o.type === 'edit' ? [] : feat(o, true).slice(0, 3000)); }
    sheet('Journey', `<label class="note" for="opName">Name</label><input class="in" id="opName" data-id="${o.id}" value="${esc(o.name)}" maxlength="80">
    <div class="tiles"><div><b>${fDate(o.t)}</b>date</div><div><b>${o.dur ? fTime(o.dur) : o.t1 > o.t ? fTime(o.t1 - o.t) : 'Not known'}</b>duration</div><div><b>${fDist(o.dist || 0)}</b>distance</div><div><b>${fArea(o.area || 0)}</b>new area</div></div>
    <p class="row" style="margin-top:16px"><button class="btn w" data-act="gpx" data-id="${o.id}" ${o.parts?.length ? '' : 'disabled'}>Export GPX</button><button class="btn w" data-act="del" data-id="${o.id}">Delete</button></p>`, 'op'); $('veil').classList.remove('open');
  },
  del(id) { const o = ops.find(x => x.id === id); sheet('Delete journey', `<p>Delete “${esc(o.name)}”? The fog returns over any place that only this entry cleared. You cannot undo this action.</p><div class="row"><button class="btn w" data-act="journal">Keep</button><button class="btn p w" data-act="delYes" data-id="${id}">Delete</button></div>`); },
  layers() {
    const g = { map: `linear-gradient(120deg,${PAL.day.land} 55%,${PAL.day.sea} 56%)`, sat: 'linear-gradient(120deg,#5b7046 0 30%,#7d7a52 31% 55%,#123a52 56%)', auto: 'linear-gradient(120deg,#eef0f7 50%,#3a2f4b 51%)', mist: 'linear-gradient(120deg,#f3f4fa,#c4cadc)', dusk: 'linear-gradient(120deg,#5a4a72,#2a2038)', ink: 'linear-gradient(120deg,#39404a,#0b0d11)' }, pick = (k, l) => `<div class="styles">${l.map(([v, n]) => `<button class="${S[k] === v ? 'on' : ''}" data-act="pick" data-k="${k}" data-v="${v}" aria-pressed="${S[k] === v}"><i style="background:${g[v]}"></i>${n}</button>`).join('')}</div>`, sw = (k, n, d) => `<label class="set" for="sw-${k}">${n}<input type="checkbox" class="sw" id="sw-${k}" data-k="${k}" ${S[k] ? 'checked' : ''}><small>${d}</small></label>`;
    sheet('Appearance', `<h3 style="margin-top:4px">Map</h3>${pick('base', [['map', 'Streets'], ['sat', 'Satellite']])}<h3>Fog</h3>${pick('fog', [['auto', 'Automatic'], ['mist', 'Mist'], ['dusk', 'Dusk'], ['ink', 'Ink']])}
    <label class="set" for="dens" style="margin-top:10px">Fog density<output id="densOut">${Math.round(S.density * 100)}%</output><input type="range" id="dens" min="40" max="100" value="${S.density * 100}"></label>
    ${sw('labels', 'Place names above the fog', 'Turn this off to hide names until you clear the area.')}${sw('trails', 'Show my paths', 'Draws a line along every journey in the journal.')}
    <div class="set">Colours<div class="seg">${[['auto', 'Automatic'], ['light', 'Light'], ['dark', 'Dark']].map(([v, n]) => `<button class="${S.theme === v ? 'on' : ''}" data-act="pick" data-k="theme" data-v="${v}">${n}</button>`).join('')}</div></div>`, 'layers');
  },
  async more() {
    let use = ''; try { const e = await navigator.storage.estimate(), p = await navigator.storage.persisted?.(); use = `This app uses ${nf(e.usage / 1e6, 1)} MB. ${p ? 'iOS has marked this storage as persistent.' : 'Export a backup regularly to protect your data.'}`; } catch {}
    const cur = S.worlds.find(w => w.id === S.world), age = S.backup ? Math.floor((Date.now() - S.backup) / 864e5) : -1;
    sheet('More', `${PREVIEW || APPMODE || !IOS ? '' : `<button class="btn s" style="width:100%" data-act="install">How to install this app</button>`}
    <h3>World</h3><select id="world" aria-label="World">${S.worlds.map(w => `<option value="${esc(w.id)}" ${w.id === S.world ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}</select><p class="note">Each world has its own fog and journal. For example, you can keep one for journeys on foot.</p><div class="row"><button class="btn w" data-act="newWorld">New world</button><button class="btn w" data-act="renWorld">Rename</button><button class="btn w" data-act="delWorld" ${S.worlds.length < 2 ? 'disabled' : ''}>Delete</button></div>
    <h3>Backup</h3><p class="note">${age < 0 ? 'You have not exported a backup of this app yet.' : age ? `Your last backup was ${age} day${age > 1 ? 's' : ''} ago.` : 'You exported a backup today.'} Save the file in iCloud Drive. Importing it on another device adds its journeys there.</p><div class="row"><button class="btn s w" data-act="backup">Export backup</button><button class="btn w" data-act="import">Import</button></div>
    <p class="row"><button class="btn w" data-act="snaps">Snapshots of ${esc(cur?.name)}</button></p>
    <h3>Recording</h3><label class="set" for="rad">Width cleared along a path<output id="radOut">${fShort(S.r * 2)}</output><input type="range" id="rad" min="10" max="150" step="5" value="${S.r}"></label>
    <div class="set"><label for="bridge">Join gaps of up to</label><select id="bridge" style="width:auto">${[[0, 'Never join'], [500, fShort(500)], [2000, fShort(2000)], [10000, fShort(10000)], [1e9, 'Always join']].map(([v, n]) => `<option value="${v}" ${v === S.bridge ? 'selected' : ''}>${n}</option>`).join('')}</select><small>A gap occurs when you lock the phone or open another app, because iOS then stops location updates for web apps.</small></div>
    <label class="set" for="sw-wake">Keep the screen on<input type="checkbox" class="sw" id="sw-wake" data-k="wake" ${S.wake ? 'checked' : ''}><small>Recording continues only while the app is on the screen.</small></label>
    <div class="set">Units<div class="seg">${[['km', 'Kilometres'], ['mi', 'Miles']].map(([v, n]) => `<button class="${S.units === v ? 'on' : ''}" data-act="pick" data-k="units" data-v="${v}">${n}</button>`).join('')}</div></div>
    <p class="note" style="margin-top:20px">${use} Your journeys stay on this device. The map services receive the areas that you view, and Nominatim receives the text of your online searches.</p>`, 'more');
  },
  search() { sheet('Search', `<form id="sf"><input class="in" id="q" type="search" enterkeyhint="search" autocomplete="off" placeholder="City, country, address, or coordinates" aria-label="Search"></form><div id="res"></div>`, 'search'); setTimeout(() => $('q')?.focus(), 60); },
  async snaps() {
    const l = (await tx(snaps, 'snaps', 'readonly', s => s.getAll()) || []).filter(s => s.world === S.world).sort((a, b) => b.t - a.t);
    sheet('Snapshots', `<p class="note">A snapshot is a copy of this world on this device. Restoring one replaces the current fog and journal.</p><button class="btn s" style="width:100%" data-act="snap">Take a snapshot now</button>${l.map(s => `<div class="item"><span>${ico('clock')}</span><span><b>${fDate(s.t)}, ${new Date(s.t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}</b><small>${fArea(s.km2)}, ${s.n} entries</small></span><span class="row"><button class="btn" data-act="snapYes" data-id="${s.id}">Restore</button></span></div>`).join('')}`, 'snaps');
  },
  install() { sheet('Install the app', `<ol><li>Tap the Share button in Safari.</li><li>Tap <b>Add to Home Screen</b>, and then tap <b>Add</b>.</li><li>Open Clearing from its icon before you record.</li></ol><p class="note">Safari and the installed app store their data separately. If you already have journeys here, export a backup first, and then import it in the installed app.</p>`); },
  welcome() {
    sheet('Clear the fog where you go', `<div class="welcome"><svg viewBox="0 0 390 190" preserveAspectRatio="xMidYMid slice"><defs><filter id="bl"><feGaussianBlur stdDeviation="9"/></filter><mask id="wm"><rect width="390" height="190" fill="#fff"/><g filter="url(#bl)" fill="none" stroke="#000" stroke-linecap="round"><path d="M-10 150C70 150 70 70 150 82s90 70 160 30 60-60 100-62" stroke-width="58"/></g></mask></defs><rect width="390" height="190" fill="#ffe2ae"/><path d="M0 0h150c-10 30-60 30-70 62S30 100 0 96zM240 190c0-40 40-46 80-50s40-30 70-30v80z" fill="#45b5b1"/><path d="M168 20c40-14 80 4 74 34s-60 24-78 8-20-36 4-42z" fill="#a6cf84"/><path d="M-10 150C70 150 70 70 150 82s90 70 160 30 60-60 100-62" fill="none" stroke="#fff" stroke-width="11"/><path d="M-10 150C70 150 70 70 150 82s90 70 160 30" fill="none" stroke="#e8431f" stroke-width="5" stroke-linecap="round"/><g mask="url(#wm)"><rect width="390" height="190" fill="#e6e8f2"/><g fill="#d3d7e6"><circle cx="60" cy="40" r="46"/><circle cx="250" cy="30" r="60"/><circle cx="340" cy="160" r="50"/><circle cx="130" cy="170" r="44"/></g></g><circle cx="310" cy="112" r="11" fill="#fff"/><circle cx="310" cy="112" r="7" fill="#e8431f"/></svg></div>
    <p>The whole world starts under fog. Record a journey, and the map clears along your path. Everything is stored on this phone.</p>${IOS && !APPMODE && !PREVIEW ? '<p><b>Install the app before you record.</b> Safari and the installed app store their data separately.</p><button class="btn s" style="width:100%;margin-bottom:10px" data-act="install">Show me how to install it</button>' : ''}
    <div style="display:grid;gap:10px"><button class="btn p" data-act="rec">Record my first journey</button><button class="btn" data-act="import">Import past journeys</button><button class="btn" data-act="edit">Paint places that I have visited</button><button class="btn" data-act="demo">Open an example world</button></div>`, 'welcome');
  }
};

/* ---------- import, export, share ---------- */
async function give(name, data, type) {
  let f = new File([data], name, { type }); if (navigator.canShare && !navigator.canShare({ files: [f] })) f = new File([data], name, { type: 'text/plain' });
  if (PREVIEW) return toast('This preview cannot save files. The installed app can.'), false;
  if (navigator.canShare?.({ files: [f] })) { try { await navigator.share({ files: [f] }); return true; } catch (e) { if (e.name === 'AbortError') return false; if (e.name === 'NotAllowedError') { return await new Promise(ok => { sheet('Your file is ready', `<p>${esc(name)}</p><button class="btn p" style="width:100%" id="giveB">Save or share</button>`); $('giveB').onclick = async () => { try { await navigator.share({ files: [f] }); ok(true); closeSheet(); } catch { ok(false); } }; }); } } }
  const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 6e4); return true;
}
const b64 = u => { let s = ''; for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode.apply(null, u.subarray(i, i + 32768)); return btoa(s); }, un64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const pack = () => JSON.stringify({ app: 'clearing', v: 1, world: S.worlds.find(w => w.id === S.world)?.name, made: Date.now(), got, ops: ops.map(o => o.data ? { ...o, keys: [...o.keys], data: b64(o.data) } : o) });
const unpack = j => j.ops.map(o => o.data ? { ...o, data: un64(o.data) } : o);
const stamp = () => { const d = new Date(), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
async function importFiles(files) {
  let list = [], ok = 0, bad = []; toast('Reading your files', 2000); const start = fog.km2;
  for (const f of files) { try { if (/\.(zip|kmz)$/i.test(f.name)) list.push(...await FileIO.unzip(await f.arrayBuffer())); else list.push({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) }); } catch (e) { bad.push(e.message); } }
  const fw = { keys: [], data: [] }; let last = null;
  for (const f of list) {
    try {
      if (FileIO.isFow(f.name)) { const r = await FileIO.fow(f.name, f.bytes); fw.keys.push(...r.keys); fw.data.push(r.data); continue; }
      if (!/\.(gpx|kml|json|geojson|xml|txt)$/i.test(f.name)) { if (list.length < 3) throw Error(`“${f.name}” is not a supported format.`); continue; }
      const r = FileIO.text(f.name, new TextDecoder().decode(f.bytes));
      if (r.backup) { const have = new Set(ops.map(o => o.id)), add = unpack(r.backup).filter(o => !have.has(o.id)); for (const o of add) { fog.apply(o); ops.push(o); await putOp(o); } ok += add.length; if (!add.length) bad.push('This world already contains every entry in that backup.'); last = add.at(-1) || last; continue; }
      for (const k of r) {
        const parts = k.lines.filter(l => l.length).map(l => ({ e: 0, r: S.r, s: l.flatMap(p => [+(+p[0]).toFixed(6), +(+p[1]).toFixed(6), p[2] || 0]) })); if (!parts.length) continue;
        let t = Infinity, t1 = 0; for (const p of parts) for (let i = 2; i < p.s.length; i += 3) if (p.s[i]) { t = Math.min(t, p.s[i]); t1 = Math.max(t1, p.s[i]); }
        const op = { id: uid(), type: 'import', name: k.name, t: isFinite(t) ? t : Date.now(), t1, parts, dist: lengthOf(parts) }, a = fog.km2; fog.apply(op); op.area = fog.km2 - a; op.seq = Date.now() + ops.length / 1e4; ops.push(op); await putOp(op); ok++; last = op;
      }
    } catch (e) { bad.push(e.message); }
    await new Promise(r => setTimeout(r));
  }
  if (fw.keys.length) { const data = new Uint8Array(fw.keys.length * 512); let o = 0; for (const d of fw.data) { data.set(d, o); o += d.length; } const op = { id: uid(), type: 'bitmap', name: 'Fog of World import', t: Date.now(), keys: fw.keys, data, dist: 0 }; await commit(op); ok++; last = op; }
  ops.sort((a, b) => a.seq - b.seq); undoStack.length = 0; await flush(); changed(); refresh();
  if (ok) { closeSheet(); const b = last && bounds(last); if (b && b[0][0] <= b[1][0]) map.fitBounds(b, { padding: 90, maxZoom: 14, duration: 1800 }); toast(`Imported ${ok} ${ok > 1 ? 'entries' : 'entry'} and cleared ${fArea(fog.km2 - start)} of new ground.`, 5000); }
  if (bad.length) toast(bad[0], 7000);
}
async function shareCard() {
  const s = stats(), src = await new Promise(ok => { map.once('render', () => { const m = map.getCanvas(), c = document.createElement('canvas'); c.width = m.width; c.height = m.height; c.getContext('2d').drawImage(m, 0, 0); ok(c); }); map.triggerRepaint(); });
  const W = 1080, H = 1350, c = document.createElement('canvas'), g = c.getContext('2d'); c.width = W; c.height = H; const dark = isDark(), bg = g.createRadialGradient(W / 2, 460, 80, W / 2, 460, 900); bg.addColorStop(0, dark ? '#4a3a5c' : '#2b6f78'); bg.addColorStop(1, dark ? '#0c0912' : '#0a1d25'); g.fillStyle = bg; g.fillRect(0, 0, W, H);
  const k = Math.max(W / src.width, 1010 / src.height); g.drawImage(src, (W - src.width * k) / 2, (1010 - src.height * k) / 2, src.width * k, src.height * k);
  g.fillStyle = dark ? '#221e2d' : '#11716f'; g.fillRect(0, 1010, W, 340); g.fillStyle = '#fff'; const F = (w, z) => `${w} ${z}px ui-rounded, "SF Pro Rounded", system-ui, sans-serif`; g.font = F(800, 96); g.fillText(fArea(s.km2), 64, 1130); g.font = F(500, 38); g.fillText(`cleared, which is ${fPct(s.km2 / EARTH * 100)} of Earth`, 66, 1186);
  [[`Level ${s.lv}`, s.rank], [String(s.countries.length), s.countries.length === 1 ? 'country' : 'countries'], [String(s.cities.length), s.cities.length === 1 ? 'city' : 'cities'], [fDist(s.dist), 'travelled']].forEach((a, i) => { const x = [66, 420, 610, 760][i]; g.font = F(700, 42); g.fillText(a[0], x, 1270); g.font = F(500, 28); g.fillText(a[1], x, 1310); });
  g.font = F(500, 22); g.textAlign = 'right'; g.fillStyle = '#ffffffb0'; g.fillText(omt || S.base === 'sat' ? (S.base === 'sat' ? 'Sentinel-2 cloudless by EOX, Copernicus 2020' : '© OpenStreetMap contributors, OpenMapTiles') : 'Natural Earth', W - 40, 1052); g.textAlign = 'left';
  const blob = await new Promise(r => c.toBlob(r, 'image/png')), url = URL.createObjectURL(blob);
  sheet('Share picture', `<img src="${url}" alt="A picture of the map and progress" style="width:100%;border-radius:22px;display:block"><p class="note">The picture shows the current map view. Close this panel and move the map to choose another view.</p><button class="btn p" style="width:100%" id="shB">Share or save</button>`); $('shB').onclick = () => give('clearing-map.png', blob, 'image/png');
}

/* An example world with invented journeys between real cities. */
async function demo() {
  const C = n => { const c = atlas.cities.find(c => c[0] === n); return [c[1], c[2]]; }, day = 864e5, now = Date.now(); let id = 0;
  const go = async (names, ago, r, hours, label) => { const s = []; const t0 = now - ago * day; for (let i = 1; i < names.length; i++) greatCircle(C(names[i - 1]), C(names[i])).forEach((p, j) => { if (j || i === 1) s.push(+p[0].toFixed(4), +p[1].toFixed(4), 0); }); const n = s.length / 3; for (let i = 0; i < n; i++) s[i * 3 + 2] = Math.round(t0 + i / n * hours * 36e5); const op = { id: 'demo' + id++, type: 'import', name: label || `${names[0]} to ${names.at(-1)}`, t: t0, t1: t0 + hours * 36e5, parts: [{ e: 0, r, s }] }; op.dist = lengthOf(op.parts); const a = fog.km2; fog.apply(op); op.area = fog.km2 - a; op.seq = now + id; ops.push(op); await putOp(op); };
  const roam = async (n, ago, r, k) => { const [x, y] = C(n), s = []; let a = id * 2.1, px = x, py = y, R = seedRnd(id + 3); for (let i = 0; i < k; i++) { a += (R() - .5) * 1.5; px += Math.cos(a) * r / 6e4 / Math.cos(y * RAD); py += Math.sin(a) * r / 9e4; px += (x - px) * .03; py += (y - py) * .03; s.push(+px.toFixed(5), +py.toFixed(5), Math.round(now - ago * day + i * 6e4)); } const op = { id: 'demo' + id++, type: 'import', name: `Days around ${n}`, t: now - ago * day, t1: now - ago * day + k * 6e4, parts: [{ e: 0, r, s }] }; op.dist = lengthOf(op.parts); const b = fog.km2; fog.apply(op); op.area = fog.km2 - b; op.seq = now + id; ops.push(op); await putOp(op); };
  const seedRnd = n => { let q = n * 7919 + 11; return () => (q = q * 16807 % 2147483647) / 2147483647; };
  await roam('Lisbon', 210, 700, 260); await go(['Lisbon', 'Porto', 'Salamanca', 'Madrid'], 190, 80, 30); await roam('Madrid', 187, 700, 160); await go(['Madrid', 'Zaragoza', 'Barcelona', 'Marseille', 'Nice', 'Genoa', 'Florence', 'Rome'], 80, 150, 90); await roam('Rome', 146, 800, 200);
  await go(['Rome', 'Athens', 'Istanbul'], 118, 80, 9); await go(['Istanbul', 'Paris'], 96, 80, 4); await roam('Paris', 94, 800, 220); await go(['Paris', 'Brussels', 'Amsterdam', 'Hamburg', 'Berlin', 'Prague', 'Vienna'], 70, 80, 50); await go(['Vienna', 'Cairo'], 44, 80, 4); await roam('Cairo', 42, 900, 200); await go(['Paris', 'New York'], 20, 80, 8); await roam('New York', 18, 700, 200);
  await flush();
}
async function openDemo() { if (!S.worlds.some(w => w.id === 'demo')) S.worlds.push({ id: 'demo', name: 'Example world' }); S.world = 'demo'; save(); await loadWorld(); if (!ops.length) { if ($('bootN')) $('bootN').textContent = 'Preparing the example'; await demo(); } }

/* ---------- toasts, search, events ---------- */
function toast(m, ms = 3500, act) { const e = document.createElement('div'); e.textContent = m; if (act) { const b = document.createElement('button'); b.textContent = act[0]; b.onclick = () => { e.remove(); act[1](); }; e.append(b); } $('toast').append(e); while ($('toast').children.length > 2) $('toast').firstChild.remove(); setTimeout(() => e.remove(), ms); }
const fold = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const row = r => `<div class="item"><span>${ico(r.i)}</span><button data-act="fly" data-x="${+r.x}" data-y="${+r.y}" data-z="${r.z}" style="text-align:left;overflow:hidden"><b>${esc(r.n)}</b><small>${esc(r.d)}</small></button><button class="btn" data-act="mark" data-x="${+r.x}" data-y="${+r.y}" data-n="${esc(r.n)}">Clear</button></div>`;
function local(q) {
  const m = q.match(/^\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*$/); if (m && Math.abs(m[1]) <= 85 && Math.abs(m[2]) <= 180) return [{ n: `${m[1]}, ${m[2]}`, d: 'Coordinates', x: m[2], y: m[1], z: 14, i: 'flag' }];
  const f = fold(q.trim()); if (f.length < 2) return []; const st = s => fold(s).startsWith(f);
  return [...worldGeo.features.filter(c => st(c.properties.n)).slice(0, 4).map(c => ({ n: c.properties.n, d: 'Country or territory', x: c.properties.l[0], y: c.properties.l[1], z: 4, i: 'globe' })), ...atlas.cities.filter(c => st(c[0])).slice(0, 10).map(c => ({ n: c[0], d: c[3], x: c[1], y: c[2], z: 11, i: 'city' }))];
}
async function nominatim(q) {
  if (PREVIEW) return; const n = document.createElement('p'); n.className = 'note'; n.textContent = 'Searching online'; $('res').append(n);
  try { const j = await (await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&q=' + encodeURIComponent(q))).json(); if (!$('res')) return; n.remove(); $('res').innerHTML = (j.length ? j.map(p => row({ n: p.name || p.display_name.split(',')[0], d: p.display_name, x: p.lon, y: p.lat, z: p.type === 'country' ? 4 : 14, i: 'flag' })).join('') : '<p class="note">No places match this search.</p>') + '<p class="note">Search results © OpenStreetMap contributors</p>'; } catch { n.textContent = 'Online search is not available. The list shows places stored in the app.'; }
}
const ACT = {
  close: () => { const w = sheetName; closeSheet(); if (w === 'op') setFocus([]); }, stats: () => V.stats(), badges: () => V.badges(), journal: () => { setFocus([]); V.journal(); }, layers: () => V.layers(), more: () => V.more(), search: () => V.search(), snaps: () => V.snaps(), install: () => V.install(), op: d => V.op(d.id), del: d => V.del(d.id),
  edit: () => { closeSheet(); if (rec) return toast('Finish the recording before you edit the map.'); startEdit(); }, editDone: endEdit, tool: d => setTool(d.v), undo: () => { if (tool === 'route' && routePts.length) { routePts.pop(); drawRoute(); } else undo(); },
  time: () => rec ? toast('Finish the recording before you open the time machine.') : startTime(), timeDone: endTime, tPlay: play,
  rec: () => { closeSheet(); if (rec) { follow(true); if (me) map.flyTo({ center: [me.x, me.y], zoom: Math.max(15.5, map.getZoom()) }); } else startRec(); }, pause, stop: () => stopRec(), pocket: () => { $('pocket').hidden = false; hud(); },
  locate: () => { if (!startWatch()) return; compass(); follow(true); if (me) map.flyTo({ center: [me.x, me.y], zoom: Math.max(15.5, map.getZoom()), bearing: 0, duration: 1600 }); else toast('Looking for your position.'); },
  globe: () => { follow(false); map.flyTo({ zoom: 1.4, bearing: 0, pitch: 0, duration: 2200 }); },
  fly: d => { closeSheet(); follow(false); map.flyTo({ center: [+d.x, +d.y], zoom: +d.z, duration: 2200 }); },
  mark: async d => { const op = { id: uid(), type: 'edit', t: Date.now(), name: 'Marked ' + d.n, dist: 0, parts: [{ e: 0, r: 1000, s: [+d.x, +d.y, 0] }] }; closeSheet(); map.flyTo({ center: [+d.x, +d.y], zoom: 12.5, duration: 1800 }); const a = fog.km2, keep = new Map(); fog.apply(op, keep); op.area = fog.km2 - a; pushUndo({ keep, op }); await commit(op, true); refresh(); toast(`Cleared the area within ${fShort(1000)} of ${d.n}.`, 6000, ['Undo', undo]); },
  import: () => { $('file').value = ''; $('file').click(); }, share: () => { closeSheet(); setTimeout(shareCard, 350); },
  gpx: d => { const l = (d.id ? ops.filter(o => o.id === d.id) : ops.filter(o => o.type !== 'edit' && o.parts)); give(`clearing-${d.id ? 'journey' : 'journeys'}-${stamp()}.gpx`, FileIO.gpx(l, esc), 'application/gpx+xml'); },
  delYes: async d => { const i = ops.findIndex(o => o.id === d.id); ops.splice(i, 1); setFocus([]); undoStack.length = 0; closeSheet(); await tx(db, 'ops', 'readwrite', s => s.delete(d.id)); await rebuild(); refresh(); toast('The journey was deleted.'); },
  backup: async () => { if (await give(`clearing-backup-${stamp()}.json`, pack(), 'application/json')) { S.backup = Date.now(); save(); if (sheetName === 'more') V.more(); } },
  snap: async () => { try { await tx(snaps, 'snaps', 'readwrite', s => s.put({ id: uid(), world: S.world, t: Date.now(), km2: fog.km2, n: ops.length, data: pack() })); toast('The snapshot was saved.'); } catch (e) { saveFail(e); } V.snaps(); },
  snapYes: async d => { const s = await tx(snaps, 'snaps', 'readonly', q => q.get(d.id)), j = JSON.parse(s.data); if (rec) return toast('Finish the recording first.'); closeSheet(); await tx(snaps, 'snaps', 'readwrite', q => q.put({ id: uid(), world: S.world, t: Date.now(), km2: fog.km2, n: ops.length, data: pack() })); ops = unpack(j); got = j.got || {}; await tx(db, 'ops', 'readwrite', q => { q.clear(); ops.forEach(o => q.put(o)); }); await tx(db, 'kv', 'readwrite', q => q.put(got, 'got')); undoStack.length = 0; await rebuild('Restoring the snapshot'); refresh(); toast('The snapshot was restored. The previous state was saved as a new snapshot.', 5000); },
  newWorld: () => { sheet('New world', `<input class="in" id="wn" maxlength="40" placeholder="Name, such as On foot" aria-label="Name"><p><button class="btn p" style="width:100%" id="wb">Create</button></p>`); $('wb').onclick = () => { const w = { id: uid(), name: $('wn').value.trim() || 'New world' }; S.worlds.push(w); switchWorld(w.id); }; },
  renWorld: () => { const w = S.worlds.find(w => w.id === S.world); sheet('Rename world', `<input class="in" id="wn" maxlength="40" value="${esc(w.name)}" aria-label="Name"><p><button class="btn p" style="width:100%" id="wb">Save</button></p>`); $('wb').onclick = () => { w.name = $('wn').value.trim() || w.name; save(); V.more(); }; },
  delWorld: () => { if (rec) return toast('Finish the recording first.'); const w = S.worlds.find(w => w.id === S.world); sheet('Delete world', `<p>Delete “${esc(w.name)}” with its fog, its ${ops.length} journal entries, and its snapshots? You cannot undo this action.</p><div class="row"><button class="btn w" data-act="more">Keep</button><button class="btn p w" id="wb">Delete</button></div>`); $('wb').onclick = async () => { const id = w.id; S.worlds = S.worlds.filter(x => x !== w); await switchWorld(S.worlds[0].id); indexedDB.deleteDatabase('clearing-' + id); const l = await tx(snaps, 'snaps', 'readonly', s => s.getAll()) || []; tx(snaps, 'snaps', 'readwrite', s => l.filter(x => x.world === id).forEach(x => s.delete(x.id))); }; },
  pick: d => { S[d.k] = d.v; save(); if (d.k === 'units') { paintTop(); V.more(); return; } if (d.k === 'theme') theme(); if (d.k === 'fog') refresh(); else restyle(); V.layers(); },
  demo: async () => { closeSheet(); await openDemo(); changed(); refresh(); map.flyTo({ center: [12, 40], zoom: 3, duration: 2500 }); toast('This example world contains invented journeys. To return to your own world, open More.', 6000); }
};
async function switchWorld(id) { if (rec) return toast('Finish the recording before you change worlds.'); await flush(); S.world = id; save(); closeSheet(); await loadWorld(); changed(); refresh(); toast(`You opened “${S.worlds.find(w => w.id === id)?.name}”.`); }
const theme = () => { if (S.theme !== 'auto') root.dataset.theme = S.theme; else if (!PREVIEW) delete root.dataset.theme; };
function drawRoute() { const c = []; for (let i = 1; i < routePts.length; i++) c.push(...greatCircle(routePts[i - 1], routePts[i])); setFocus([...(c.length ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: c } }] : []), ...routePts.map(p => ({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: p } }))]); paintUndo(); }

function events() {
  document.addEventListener('click', e => { const b = e.target.closest('[data-act]'); if (b && !b.disabled) Promise.resolve(ACT[b.dataset.act]?.(b.dataset)).catch(x => { console.error(x); toast('That action did not finish. ' + (x.message || '')); }); });
  document.addEventListener('input', e => { const t = e.target; if (t.id === 'size') { S.brush = +t.value; save(); sizeUI(); } if (t.id === 'tSlide') { if (playing) play(); seek(t.value / 1000); } if (t.id === 'dens') { S.density = t.value / 100; $('densOut').textContent = t.value + '%'; } if (t.id === 'rad') { S.r = +t.value; $('radOut').textContent = fShort(S.r * 2); save(); } if (t.id === 'q') $('res').innerHTML = local(t.value).map(row).join(''); });
  document.addEventListener('change', e => { const t = e.target; if (t.id === 'dens') { save(); refresh(); } if (t.classList.contains('sw')) { S[t.dataset.k] = t.checked; save(); if (t.dataset.k === 'wake') { if (rec) wakeLock(t.checked); } else restyle(); } if (t.id === 'bridge') { S.bridge = +t.value; save(); } if (t.id === 'world') switchWorld(t.value); if (t.id === 'opName') { const o = ops.find(o => o.id === t.dataset.id); if (o && t.value.trim()) { o.name = t.value.trim(); putOp(o); } } if (t.id === 'file' && t.files.length) importFiles([...t.files]); });
  document.addEventListener('submit', e => { e.preventDefault(); if (e.target.id === 'sf') { const q = $('q').value.trim(); $('q').blur(); if (q) nominatim(q); } });
  addEventListener('keydown', e => { if (e.key === 'Escape') ACT.close(); });
  const H = $('sheetH'), sh = $('sheet'); let y0 = null; H.addEventListener('pointerdown', e => { if (e.target.closest('button')) return; y0 = e.clientY; H.setPointerCapture(e.pointerId); sh.style.transition = 'none'; }); H.addEventListener('pointermove', e => { if (y0 !== null) sh.style.transform = `translateY(${Math.max(0, e.clientY - y0)}px)`; }); const up = e => { if (y0 === null) return; const d = e.clientY - y0; y0 = null; sh.style.transition = ''; sh.style.transform = ''; if (d > 90) ACT.close(); }; H.addEventListener('pointerup', up); H.addEventListener('pointercancel', up);
  map.on('mousedown', drawStart); map.on('mousemove', drawMove); addEventListener('mouseup', drawEnd); map.on('touchstart', drawStart); map.on('touchmove', drawMove); map.on('touchend', drawEnd); map.on('touchcancel', drawCancel);
  map.on('click', e => { if (!$('edit').hidden && tool === 'route') { routePts.push([+e.lngLat.wrap().lng.toFixed(5), +e.lngLat.lat.toFixed(5)]); drawRoute(); } });
  const pb = $('pB'); let hold = 0, p = 0; const end = () => { clearInterval(hold); p = 0; pb.style.setProperty('--p', '0%'); }; pb.addEventListener('pointerdown', () => { hold = setInterval(() => { p += 4; pb.style.setProperty('--p', p + '%'); if (p >= 100) { end(); $('pocket').hidden = true; } }, 40); }); for (const k of ['pointerup', 'pointercancel', 'pointerleave']) pb.addEventListener(k, end);
  mq.addEventListener('change', () => { if (S.theme === 'auto') restyle(); }); if (PREVIEW) new MutationObserver(() => restyle()).observe(root, { attributes: true, attributeFilter: ['data-theme'] });
  addEventListener('online', online);
}

(async () => {
  try {
    theme(); root.classList.toggle('night', isDark());
    const [w, c] = await Promise.all(['world.json', 'cities.json'].map(f => fetch(f).then(r => { if (!r.ok) throw Error(f + ' is missing from the web address.'); return r.json(); }))); worldGeo = w; atlas = new Atlas(w, c);
    const pt = (p, x, y) => ({ type: 'Feature', properties: p, geometry: { type: 'Point', coordinates: [x, y] } }); places = { labels: { type: 'FeatureCollection', features: w.features.map(f => pt({ n: f.properties.n, r: f.properties.l[2] }, f.properties.l[0], f.properties.l[1])) }, cities: { type: 'FeatureCollection', features: c.map((q, i) => pt({ n: q[0], i, b: q[4] > 1e6 || q[5] ? 1 : 0 }, q[1], q[2])) } };
    snaps = await openDB('clearing-snaps', [['snaps', { keyPath: 'id' }]]).catch(() => null);
    if (PREVIEW) { await openDemo(); S.view ||= { center: [14, 42], zoom: 2.6 }; S.seen = true; } else { await loadWorld(); navigator.storage?.persist?.().catch(() => {}); if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(e => console.warn(e)); }
    initMap(); events(); changed(); $('boot').classList.add('gone'); setTimeout(() => $('boot').remove(), 600); online();
    if (PREVIEW) toast('This is a preview with invented journeys. Location, street maps, and file export work only in the installed app.', 8000); else if (!S.seen) V.welcome();
    if (location.hash === '#test') window.T = { S, map, fog, get ops() { return ops; }, onPos, startRec, stopRec, importFiles, stats, ACT, V, pack, get rec() { return rec; }, get ev() { return ev; } };
  } catch (e) { console.error(e); $('bootN').textContent = 'The app could not start. ' + e.message; }
})();
}
