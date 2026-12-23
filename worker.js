/* Measures the cleared area away from the page, so that the map stays responsive. */
importScripts('geometry.js');
let land, cities;
onmessage = ({ data }) => { if (data.world) { land = prepLand(data.world); cities = data.cities; return; } try { postMessage({ id: data.id, ...measure(data.shapes, land, cities) }); } catch (e) { postMessage({ id: data.id, error: String(e) }); } };
