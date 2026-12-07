// ---------------------------------------------------------------------------
// mapRegistry.js
//
// This module holds every Leaflet instance (the map itself, tile layers,
// marker objects, polylines, edge-label markers). NONE of this lives inside
// Alpine's reactive `x-data` object. Leaflet mutates these instances very
// frequently (drag handlers, internal Leaflet state, DOM nodes attached to
// `_leaflet_id`, etc.) and if Alpine's Proxy wraps them, Leaflet's internal
// assumptions about object identity and non-enumerable properties break in
// subtle, hard-to-debug ways (duplicated DOM nodes, drag handlers firing
// twice, memory leaks, infinite reactivity loops).
//
// The rule enforced throughout this file and graphApp.js is:
//   -> Alpine's x-data only ever stores plain, serializable data
//      (numbers, strings, plain arrays/objects of primitives).
//   -> Every Leaflet object (L.Map, L.Marker, L.Polyline, L.LayerGroup,
//      L.TileLayer, L.DivIcon) lives ONLY in this module-scope registry.
//   -> Alpine methods call the pure functions exported here, passing plain
//      values in and getting plain values (or nothing) back.
// ---------------------------------------------------------------------------

import L from 'leaflet';
import { toPng } from 'html-to-image';

/** @type {{
 *   map: import('leaflet').Map | null,
 *   tileDark: import('leaflet').TileLayer | null,
 *   tileLight: import('leaflet').TileLayer | null,
 *   markerLayers: Record<string, import('leaflet').LayerGroup>,
 *   vertexLabelLayers: Record<string, import('leaflet').LayerGroup>,
 *   polylineLayers: Record<string, import('leaflet').LayerGroup>,
 *   edgeLabelLayers: Record<string, import('leaflet').LayerGroup>,
 *   markerIndex: Record<string, import('leaflet').Marker>,
 *   requestVersion: Record<string, number>,
 * }}
 */
export const registry = {
  map: null,
  tileDark: null,
  tileLight: null,
  // one LayerGroup per route id, each holding that route's vertex markers
  markerLayers: {},
  vertexLabelLayers: {},
  // one LayerGroup per route id, each holding that route's polyline segments
  polylineLayers: {},
  // one LayerGroup per route id, each holding that route's edge distance labels
  edgeLabelLayers: {},
  // flat index: markerId -> L.Marker, for quick lookup on drag events
  markerIndex: {},
  // per-route counter used to discard stale async OSRM responses
  requestVersion: {},
};

// Tile Terang (OpenStreetMap standar - bersih & jelas untuk cetak laporan)
export const TILE_LIGHT_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';

// Tile Gelap (Alternatif Esri Dark Gray tanpa API key)
export const TILE_DARK_URL = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}';

const TILE_ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; Esri';
/**
 * Create the Leaflet map once and attach it to the given DOM element id.
 * Safe to call more than once; subsequent calls are no-ops.
 */
export function initMap(elementId, center, zoom, mapStyle, onMapClick) {
  if (registry.map) return registry.map;

  const map = L.map(elementId, {
    center,
    zoom,
    zoomControl: true,
    attributionControl: true,
    preferCanvas: true,
  });

  registry.tileDark = L.tileLayer(TILE_DARK_URL, {
    attribution: TILE_ATTRIBUTION,
    maxZoom: 20,
    subdomains: 'abcd',
    crossOrigin: true,
  });
  registry.tileLight = L.tileLayer(TILE_LIGHT_URL, {
    attribution: TILE_ATTRIBUTION,
    maxZoom: 20,
    crossOrigin: true,
    subdomains: 'abcd',
  });

  (mapStyle === 'light' ? registry.tileLight : registry.tileDark).addTo(map);

  map.on('click', (e) => {
    if (typeof onMapClick === 'function') {
      onMapClick(e.latlng.lat, e.latlng.lng);
    }
  });

  registry.map = map;

  // Leaflet sometimes measures its container before layout settles
  // (flex/grid parents especially); re-measure after first paint.
  setTimeout(() => map.invalidateSize(), 0);
  setTimeout(() => map.invalidateSize(), 250);

  return map;
}

export function setMapStyle(mapStyle) {
  if (!registry.map) return;
  const { map, tileDark, tileLight } = registry;
  if (mapStyle === 'light') {
    if (map.hasLayer(tileDark)) map.removeLayer(tileDark);
    if (!map.hasLayer(tileLight)) tileLight.addTo(map);
  } else {
    if (map.hasLayer(tileLight)) map.removeLayer(tileLight);
    if (!map.hasLayer(tileDark)) tileDark.addTo(map);
  }
}

export function flyTo(center, zoom) {
  if (!registry.map) return;
  registry.map.setView(center, zoom, { animate: true });
}

export function invalidateSize() {
  if (!registry.map) return;
  registry.map.invalidateSize();
}

function ensureRouteLayers(routeId) {
  if (!registry.markerLayers[routeId]) {
    registry.markerLayers[routeId] = L.layerGroup();
  }
  if (!registry.polylineLayers[routeId]) {
    registry.polylineLayers[routeId] = L.layerGroup();
  }
  if (!registry.edgeLabelLayers[routeId]) {
    registry.edgeLabelLayers[routeId] = L.layerGroup();
  }
  if (!registry.vertexLabelLayers[routeId]) {
    registry.vertexLabelLayers[routeId] = L.layerGroup();
  }
}

/** Remove every layer belonging to a route from both the map and the registry. */
export function destroyRouteLayers(routeId) {
  const { map } = registry;
  [registry.markerLayers, registry.vertexLabelLayers, registry.polylineLayers, registry.edgeLabelLayers].forEach((bucket) => {
    const layer = bucket[routeId];
    if (layer) {
      if (map && map.hasLayer(layer)) map.removeLayer(layer);
      layer.clearLayers();
      delete bucket[routeId];
    }
  });
  Object.keys(registry.markerIndex).forEach((markerId) => {
    if (markerId.startsWith(routeId + '::')) {
      delete registry.markerIndex[markerId];
    }
  });
}

function vertexDivIcon(color, label, isActive, size = 32) {
  return L.divIcon({
    className: '',
    html: `<div class="gr-vertex-marker" style="width:${size}px;height:${size}px;font-size:${Math.max(8, Math.round(size * 0.4))}px;background:${color};${
      isActive ? 'outline:3px solid rgba(255,255,255,0.55);outline-offset:2px;' : ''
    }">${label}</div>`,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
  });
}

function vertexLabelOffset(map, vertices, index, vertexSize) {
  const current = map.latLngToLayerPoint([vertices[index].lat, vertices[index].lng]);
  const previous = vertices[index - 1];
  const next = vertices[index + 1];
  const from = previous
    ? map.latLngToLayerPoint([previous.lat, previous.lng])
    : current;
  const to = next
    ? map.latLngToLayerPoint([next.lat, next.lng])
    : current;
  let dx = to.x - from.x;
  let dy = to.y - from.y;
  let length = Math.hypot(dx, dy);

  if (length < 0.01) {
    dx = 1;
    dy = 0;
    length = 1;
  }

  const side = index % 2 === 0 ? -1 : 1;
  const distance = vertexSize / 2 + 32;
  return [(-dy / length) * distance * side, (dx / length) * distance * side];
}

function edgeLabelOffset(map, latlngs, middleIndex, distance, side) {
  const start = map.latLngToLayerPoint(latlngs[Math.max(0, middleIndex - 1)]);
  const end = map.latLngToLayerPoint(latlngs[Math.min(latlngs.length - 1, middleIndex + 1)]);
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy) || 1;
  return [(-dy / length) * distance * side, (dx / length) * distance * side];
}

function labelPosition(map, lat, lng, offset) {
  const point = map.latLngToLayerPoint([lat, lng]);
  return map.layerPointToLatLng([point.x + offset[0], point.y + offset[1]]);
}

function labelIcon(content, className, fontSize, color, angle = 0) {
  const element = document.createElement('span');
  element.className = className;
  element.textContent = content;
  element.style.fontSize = `${fontSize}px`;
  element.style.setProperty('--edge-color', color);
  element.style.transform = `translate(-50%, -50%) rotate(${angle}deg)`;
  return L.divIcon({
    className: 'gr-map-label-anchor',
    html: element,
    iconSize: [1, 1],
    iconAnchor: [0, 0],
  });
}

/**
 * Full redraw of a single route's markers + polyline segments + edge labels.
 * `route` is a PLAIN object (already unwrapped from Alpine's proxy by the
 * caller via Alpine.raw / structuredClone) — this function never stores it,
 * it only reads primitive values out of it to build fresh Leaflet objects.
 *
 * @param {object} route - { id, color, vertices: [{id,lat,lng,name}], edges: [{distanceKm, geometry, fallback}] }
 * @param {boolean} isActiveRoute
 * @param {(routeId: string, vertexId: string, lat: number, lng: number) => void} onDragEnd
 * @param {(routeId: string, vertexId: string) => void} onMarkerClick
 */
export function renderRoute(route, isActiveRoute, onDragEnd, onMarkerClick, vertexSize = 32, showVertexNames = true, edgeLabelMode = 'both', vertexLabelSize = 8, edgeLabelSize = 8.5, onVertexLabelDragEnd = () => {}, onEdgeLabelDragEnd = () => {}) {
  const { map } = registry;
  if (!map) return;

  destroyRouteLayers(route.id);
  ensureRouteLayers(route.id);

  const markerLayer = registry.markerLayers[route.id];
  const vertexLabelLayer = registry.vertexLabelLayers[route.id];
  const polylineLayer = registry.polylineLayers[route.id];
  const edgeLabelLayer = registry.edgeLabelLayers[route.id];

  route.vertices.forEach((vertex, index) => {
    const label = `V${index + 1}`;
    const marker = L.marker([vertex.lat, vertex.lng], {
      draggable: true,
      icon: vertexDivIcon(route.color, label, isActiveRoute, vertexSize),
      title: vertex.name || label,
    });
    marker.on('dragend', (e) => {
      const pos = e.target.getLatLng();
      onDragEnd(route.id, vertex.id, pos.lat, pos.lng);
    });
    marker.on('click', () => onMarkerClick(route.id, vertex.id));

    const markerId = `${route.id}::${vertex.id}`;
    registry.markerIndex[markerId] = marker;
    marker.addTo(markerLayer);

    if (showVertexNames) {
      const offset = vertexLabelOffset(map, route.vertices, index, vertexSize);
      const position = Number.isFinite(vertex.labelLat) && Number.isFinite(vertex.labelLng)
        ? L.latLng(vertex.labelLat, vertex.labelLng)
        : labelPosition(map, vertex.lat, vertex.lng, offset);
      const labelMarker = L.marker(position, {
        icon: labelIcon(vertex.name || label, 'gr-vertex-name-label', vertexLabelSize, route.color),
        draggable: true,
        keyboard: false,
        riseOnHover: true,
        zIndexOffset: 1000,
      });
      labelMarker.on('dragend', (e) => {
        const pos = e.target.getLatLng();
        onVertexLabelDragEnd(route.id, vertex.id, pos.lat, pos.lng);
      });
      labelMarker.addTo(vertexLabelLayer);
    }
  });

  (route.edges || []).forEach((edge, index) => {
    const geometry = edge.geometry && edge.geometry.length > 1 ? edge.geometry : null;
    const vFrom = route.vertices[index];
    const vTo = route.vertices[index + 1];
    if (!vFrom || !vTo) return;

    const latlngs = geometry || [
      [vFrom.lat, vFrom.lng],
      [vTo.lat, vTo.lng],
    ];

    const polyline = L.polyline(latlngs, {
      color: route.color,
      weight: isActiveRoute ? 5 : 3.5,
      opacity: isActiveRoute ? 0.95 : 0.6,
      dashArray: edge.fallback ? '6 6' : null,
    });
    polyline.addTo(polylineLayer);

    const midIndex = Math.floor(latlngs.length / 2);
    const startPoint = map.latLngToLayerPoint(latlngs[Math.max(0, midIndex - 1)]);
    const endPoint = map.latLngToLayerPoint(latlngs[Math.min(latlngs.length - 1, midIndex + 1)]);
    const dx = endPoint.x - startPoint.x;
    const dy = endPoint.y - startPoint.y;
    let angle = (Math.atan2(dy, dx) * 180) / Math.PI;
    if (angle > 90) angle -= 180;
    if (angle < -90) angle += 180;
    if (edgeLabelMode !== 'hidden') {
      const streetName = (edge.streetName || 'Jalan Penghubung').replace(/^Jalan\b/i, 'Jl.');
      const distance = `${edge.distanceKm.toFixed(2)} km`;
      const labelText = edgeLabelMode === 'street'
        ? `e${index + 1} · ${streetName}`
        : edgeLabelMode === 'weight'
          ? `e${index + 1}: ${distance}`
          : `e${index + 1}: ${distance} · ${streetName}`;
      const defaultPosition = labelPosition(
        map,
        latlngs[midIndex][0],
        latlngs[midIndex][1],
        edgeLabelOffset(map, latlngs, midIndex, 18, index % 2 === 0 ? 1 : -1)
      );
      const position = Number.isFinite(edge.labelLat) && Number.isFinite(edge.labelLng)
        ? L.latLng(edge.labelLat, edge.labelLng)
        : defaultPosition;
      const edgeLabelMarker = L.marker(position, {
        icon: labelIcon(labelText, 'gr-edge-label', edgeLabelSize, route.color, angle),
        draggable: true,
        keyboard: false,
        riseOnHover: true,
        zIndexOffset: 1000,
      });
      edgeLabelMarker.on('dragend', (e) => {
        const pos = e.target.getLatLng();
        onEdgeLabelDragEnd(route.id, index, pos.lat, pos.lng);
      });
      edgeLabelMarker.addTo(edgeLabelLayer);
    }
  });

  if (isActiveRoute || true) {
    // layers are attached/detached by the caller based on filter mode;
    // creating them here is cheap and keeps this function idempotent.
  }
}

/** Attach a route's layers to the map (used by filter-mode switching). */
export function showRoute(routeId) {
  ensureRouteLayers(routeId);
  const { map } = registry;
  if (!map) return;
  [registry.markerLayers[routeId], registry.vertexLabelLayers[routeId], registry.polylineLayers[routeId], registry.edgeLabelLayers[routeId]].forEach(
    (layer) => {
      if (layer && !map.hasLayer(layer)) layer.addTo(map);
    }
  );
}

/** Detach a route's layers from the map without destroying them. */
export function hideRoute(routeId) {
  const { map } = registry;
  if (!map) return;
  [registry.markerLayers[routeId], registry.vertexLabelLayers[routeId], registry.polylineLayers[routeId], registry.edgeLabelLayers[routeId]].forEach(
    (layer) => {
      if (layer && map.hasLayer(layer)) map.removeLayer(layer);
    }
  );
}

export function fitToRoute(route) {
  const { map } = registry;
  if (!map || !route.vertices.length) return;
  const bounds = L.latLngBounds(route.vertices.map((v) => [v.lat, v.lng]));
  map.fitBounds(bounds, { padding: [64, 64], maxZoom: 16 });
}

export function fitToAllRoutes(routes) {
  const { map } = registry;
  const allVertices = routes.flatMap((r) => r.vertices);
  if (!map || !allVertices.length) return;
  const bounds = L.latLngBounds(allVertices.map((v) => [v.lat, v.lng]));
  map.fitBounds(bounds, { padding: [64, 64], maxZoom: 16 });
}

function waitForMapTiles(tileLayer) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      tileLayer?.off('load', finish);
      clearTimeout(timeoutId);
      resolve();
    };
    const timeoutId = setTimeout(finish, 12000);
    if (tileLayer?._loading) {
      tileLayer.once('load', finish);
      return;
    }
    requestAnimationFrame(() => requestAnimationFrame(finish));
  });
}

/** Export the current map at A4 portrait dimensions and restore its view. */
export async function exportMapPng(route) {
  const { map, tileDark, tileLight } = registry;
  const container = document.getElementById('gr-map');
  if (!map || !container) throw new Error('Peta belum siap untuk diekspor.');

  const originalStyle = container.getAttribute('style');
  const originalCenter = map.getCenter();
  const originalZoom = map.getZoom();
  const tileLayer = map.hasLayer(tileLight) ? tileLight : tileDark;

  try {
    Object.assign(container.style, {
      position: 'relative',
      inset: 'auto',
      width: '900px',
      height: '1273px',
      flex: 'none',
    });
    map.invalidateSize({ animate: false });
    if (route?.vertices?.length) fitToRoute(route);
    await waitForMapTiles(tileLayer);
    return await toPng(container, {
      pixelRatio: 2.5,
      cacheBust: true,
      backgroundColor: '#ffffff',
    });
  } finally {
    if (originalStyle === null) container.removeAttribute('style');
    else container.setAttribute('style', originalStyle);
    map.setView(originalCenter, originalZoom, { animate: false });
    map.invalidateSize({ animate: false });
  }
}

export function nextRequestVersion(routeId) {
  registry.requestVersion[routeId] = (registry.requestVersion[routeId] || 0) + 1;
  return registry.requestVersion[routeId];
}

export function isCurrentRequest(routeId, version) {
  return registry.requestVersion[routeId] === version;
}
