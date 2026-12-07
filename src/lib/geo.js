// ---------------------------------------------------------------------------
// geo.js — pure, side-effect-free helpers: Haversine distance + OSRM routing.
// Everything here deals only in plain numbers/arrays, so it is completely
// safe to call from Alpine-reactive code without touching the mapRegistry.
// ---------------------------------------------------------------------------

const EARTH_RADIUS_KM = 6371.0088;
const OSRM_BASE_URL = 'https://router.project-osrm.org/route/v1/driving';
const OSRM_TIMEOUT_MS = 6000;

/**
 * Great-circle distance between two lat/lng points, in kilometers.
 * Used both as the final "fallback" distance when OSRM is unreachable,
 * and as a fast initial estimate before the real OSRM call resolves.
 */
export function haversineDistanceKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

/**
 * Fetch a driving route between two points from the public OSRM demo server.
 * Returns { distanceKm, geometry: [[lat,lng], ...], fallback: boolean }.
 * Never throws — on any failure (network error, timeout, bad response,
 * OSRM "NoRoute" code) it resolves with a Haversine-based fallback instead,
 * so callers never need their own try/catch.
 */
export async function fetchOsrmEdge(lat1, lng1, lat2, lng2) {
  const url = `${OSRM_BASE_URL}/${lng1},${lat1};${lng2},${lat2}?overview=full&geometries=geojson`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), OSRM_TIMEOUT_MS);

  try {
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timeoutId);

    if (!res.ok) throw new Error(`OSRM HTTP ${res.status}`);
    const data = await res.json();

    if (data.code !== 'Ok' || !data.routes || !data.routes.length) {
      throw new Error(`OSRM code: ${data.code || 'unknown'}`);
    }

    const route = data.routes[0];
    const geometry = (route.geometry?.coordinates || []).map(([lon, lat]) => [lat, lon]);

    return {
      distanceKm: route.distance / 1000,
      geometry: geometry.length > 1 ? geometry : [[lat1, lng1], [lat2, lng2]],
      fallback: false,
    };
  } catch (err) {
    clearTimeout(timeoutId);
    return {
      distanceKm: haversineDistanceKm(lat1, lng1, lat2, lng2),
      geometry: [
        [lat1, lng1],
        [lat2, lng2],
      ],
      fallback: true,
    };
  }
}

// ---------------------------------------------------------------------------
// Multi-waypoint routing with turn-by-turn steps.
//
// One OSRM request for the whole route (instead of one per edge) keeps us well
// under the public demo server's rate limit, and `steps=true` gives us the
// street name of every segment plus the exact point of every maneuver — which
// is what lets us (a) name each edge and (b) auto-place vertices at turns.
// ---------------------------------------------------------------------------

const OSRM_STEPS_TIMEOUT_MS = 12000;
const OSRM_MAX_WAYPOINTS = 90; // public demo server caps coordinates per request

/** Normalise a street name so "Jl. Luku I" and "Jalan Luku I" compare equal. */
export function normaliseRoadName(name) {
  return (name || '')
    .toLowerCase()
    .replace(/^(jl\.?|jln\.?)\s+/, 'jalan ')
    .replace(/\s+/g, ' ')
    .trim();
}

function concatGeometry(steps) {
  const out = [];
  steps.forEach((step) => {
    (step.geometry?.coordinates || []).forEach(([lon, lat]) => {
      const last = out[out.length - 1];
      if (!last || last[0] !== lat || last[1] !== lon) out.push([lat, lon]);
    });
  });
  return out;
}

/** The street that covers the most distance of a list of steps. */
export function dominantRoadName(steps) {
  const totals = new Map();
  steps.forEach((s) => {
    const name = (s.name || '').trim();
    if (!name) return;
    const key = normaliseRoadName(name);
    const entry = totals.get(key) || { name, distance: 0 };
    entry.distance += s.distance || 0;
    totals.set(key, entry);
  });
  let best = null;
  totals.forEach((entry) => {
    if (!best || entry.distance > best.distance) best = entry;
  });
  return best ? best.name : '';
}

/** Ordered, de-duplicated list of street names travelled through by steps. */
function roadSequence(steps) {
  const names = [];
  steps.forEach((s) => {
    const name = (s.name || '').trim();
    if (!name || (s.distance || 0) < 30) return;
    if (!names.length || normaliseRoadName(names[names.length - 1]) !== normaliseRoadName(name)) names.push(name);
  });
  return names;
}

async function fetchOsrmStepsRaw(vertices) {
  const coords = vertices.map((v) => `${v.lng},${v.lat}`).join(';');
  const url = `${OSRM_BASE_URL}/${coords}?overview=false&steps=true&geometries=geojson`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), OSRM_STEPS_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`OSRM HTTP ${res.status}`);
    const data = await res.json();
    if (data.code !== 'Ok' || !data.routes?.length) throw new Error(`OSRM code: ${data.code || 'unknown'}`);
    return data.routes[0];
  } finally {
    clearTimeout(timeoutId);
  }
}

function fallbackEdge(a, b) {
  return {
    distanceKm: haversineDistanceKm(a.lat, a.lng, b.lat, b.lng),
    geometry: [[a.lat, a.lng], [b.lat, b.lng]],
    fallback: true,
    roadName: '',
    roads: [],
  };
}

/**
 * Compute every edge of a route in a single OSRM call.
 * Returns one edge per consecutive vertex pair:
 *   { distanceKm, geometry, fallback, roadName, roads }
 * Never throws — falls back to Haversine straight lines on failure.
 */
export async function fetchOsrmRouteEdges(vertices) {
  if (vertices.length < 2) return [];
  if (vertices.length > OSRM_MAX_WAYPOINTS) {
    // Split into overlapping chunks so very long routes still work.
    const edges = [];
    for (let i = 0; i < vertices.length - 1; i += OSRM_MAX_WAYPOINTS - 1) {
      edges.push(...(await fetchOsrmRouteEdges(vertices.slice(i, i + OSRM_MAX_WAYPOINTS))));
    }
    return edges;
  }
  try {
    const route = await fetchOsrmStepsRaw(vertices);
    return route.legs.map((leg, i) => {
      const geometry = concatGeometry(leg.steps);
      return {
        distanceKm: leg.distance / 1000,
        geometry: geometry.length > 1 ? geometry : [[vertices[i].lat, vertices[i].lng], [vertices[i + 1].lat, vertices[i + 1].lng]],
        fallback: false,
        roadName: dominantRoadName(leg.steps),
        roads: roadSequence(leg.steps),
      };
    });
  } catch (err) {
    const edges = [];
    for (let i = 0; i < vertices.length - 1; i++) edges.push(fallbackEdge(vertices[i], vertices[i + 1]));
    return edges;
  }
}

/**
 * Auto-place vertices at every turn of the route that passes through the
 * given anchor vertices (the user's own points: start, end, and any
 * via-points they placed). A "turn" is where the travelled street changes.
 *
 * Street runs shorter than `minSegmentKm` (roundabouts, tiny connector
 * roads, slip lanes) are absorbed into the neighbouring run so the graph
 * doesn't fill up with noise vertices.
 *
 * Returns { vertices: [{id?,lat,lng,name,auto}], edges: [...] } or throws if
 * OSRM is unreachable (the caller shows a toast — no sensible fallback).
 */
export async function detectTurnVertices(anchors, { minSegmentKm = 0.3 } = {}) {
  if (anchors.length < 2) throw new Error('Butuh minimal 2 simpul (awal & tujuan).');
  const route = await fetchOsrmStepsRaw(anchors);
  const minMeters = minSegmentKm * 1000;

  const vertices = [];
  const edges = [];

  route.legs.forEach((leg, legIndex) => {
    const start = anchors[legIndex];
    if (legIndex === 0) vertices.push({ id: start.id, lat: start.lat, lng: start.lng, name: start.name || '', auto: false });

    // 1. Group consecutive steps into runs on the same street.
    const runs = [];
    leg.steps.forEach((step) => {
      if (step.maneuver?.type === 'arrive') return;
      const name = (step.name || '').trim();
      const last = runs[runs.length - 1];
      if (last && (!name || normaliseRoadName(name) === normaliseRoadName(last.name))) {
        last.steps.push(step);
        last.distance += step.distance || 0;
      } else {
        const [lon, lat] = step.maneuver.location;
        runs.push({ name, steps: [step], distance: step.distance || 0, lat, lng: lon });
      }
    });

    if (!runs.length) {
      // Two anchors at (almost) the same spot: OSRM returns an empty leg.
      const [lon, lat] = leg.steps[0]?.maneuver?.location || [start.lng, start.lat];
      runs.push({ name: '', steps: leg.steps, distance: leg.distance || 0, lat, lng: lon });
    }

    // 2. Absorb short / unnamed runs into a neighbour (prefer the previous one).
    let changed = true;
    while (changed && runs.length > 1) {
      changed = false;
      for (let i = 0; i < runs.length; i++) {
        const run = runs[i];
        if (run.distance >= minMeters && run.name) continue;
        if (i === 0) {
          // First run is short: merge it forward, but keep the start point.
          const next = runs[1];
          next.steps = [...run.steps, ...next.steps];
          next.distance += run.distance;
          next.lat = run.lat;
          next.lng = run.lng;
          if (!next.name) next.name = run.name;
        } else {
          const prev = runs[i - 1];
          prev.steps.push(...run.steps);
          prev.distance += run.distance;
        }
        runs.splice(i, 1);
        changed = true;
        break;
      }
      // After merging, adjacent runs may now share the same street name.
      for (let i = runs.length - 1; i > 0; i--) {
        if (normaliseRoadName(runs[i].name) === normaliseRoadName(runs[i - 1].name)) {
          runs[i - 1].steps.push(...runs[i].steps);
          runs[i - 1].distance += runs[i].distance;
          runs.splice(i, 1);
          changed = true;
        }
      }
    }

    // 3. Every run boundary is a turn vertex; every run is an edge.
    runs.forEach((run, i) => {
      if (i > 0) vertices.push({ lat: run.lat, lng: run.lng, name: run.name, auto: true });
      const geometry = concatGeometry(run.steps);
      edges.push({
        distanceKm: run.distance / 1000,
        geometry: geometry.length > 1 ? geometry : [[run.lat, run.lng], [run.lat, run.lng]],
        fallback: false,
        roadName: run.name || dominantRoadName(run.steps),
        roads: roadSequence(run.steps),
      });
    });

    const end = anchors[legIndex + 1];
    vertices.push({ id: end.id, lat: end.lat, lng: end.lng, name: end.name || '', auto: false });
  });

  // Make the first edge start exactly at the user's start pin and every edge
  // end exactly at the next vertex, so polylines never show a gap.
  edges.forEach((edge, i) => {
    const a = vertices[i];
    const b = vertices[i + 1];
    if (edge.geometry.length) {
      edge.geometry[0] = [a.lat, a.lng];
      edge.geometry[edge.geometry.length - 1] = [b.lat, b.lng];
    }
  });

  return { vertices, edges };
}
