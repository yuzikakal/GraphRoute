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
