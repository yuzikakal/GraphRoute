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
 *   leaderLineLayers: Record<string, import('leaflet').LayerGroup>,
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
  leaderLineLayers: {},
  // flat index: markerId -> L.Marker, for quick lookup on drag events
  markerIndex: {},
  // per-route counter used to discard stale async OSRM responses
  requestVersion: {},
  occupiedLabelBoxes: [],
  vertexCollisionBoxes: [],
  pendingLabelLayout: [],
  fontLayoutScheduled: false,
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
    zoomSnap: 0.05,
    zoomDelta: 0.5,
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
  if (!registry.leaderLineLayers[routeId]) {
    registry.leaderLineLayers[routeId] = L.layerGroup();
  }
}

/** Remove every layer belonging to a route from both the map and the registry. */
export function destroyRouteLayers(routeId) {
  const { map } = registry;
  [registry.markerLayers, registry.vertexLabelLayers, registry.polylineLayers, registry.edgeLabelLayers, registry.leaderLineLayers].forEach((bucket) => {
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
  const fontSize = Math.max(9, Math.round(size * 0.4));
  return L.divIcon({
    className: 'gr-vertex-marker-anchor',
    html: `<div class="gr-vertex-marker flex aspect-square items-center justify-center rounded-full border-2 border-white/90 bg-current shadow-lg font-mono font-bold text-slate-950 cursor-grab active:cursor-grabbing" style="width:${size}px;height:${size}px;font-size:${fontSize}px;background:${color};border-radius:9999px;box-sizing:border-box;${
      isActive ? 'outline:3px solid rgba(255,255,255,0.7);outline-offset:2px;' : ''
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
  element.className = 'gr-rotatable-label';
  element.style.fontSize = `${fontSize}px`;
  element.style.setProperty('--edge-color', color);
  element.dataset.angle = String(angle);

  const box = document.createElement('span');
  box.className = className;

  const text = document.createElement('span');
  text.className = 'gr-label-text';
  text.textContent = content;
  box.appendChild(text);
  element.appendChild(box);

  const controls = document.createElement('span');
  controls.className = 'gr-label-rotate-controls';
  controls.innerHTML = `
    <span class="gr-label-rotate-stem"></span>
    <button type="button" class="gr-label-rotate-handle" aria-label="Putar label" title="Seret untuk memutar label">
      <svg viewBox="0 0 24 24" class="gr-rotate-icon" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/>
        <path d="M21 3v5h-5"/>
      </svg>
    </button>
    <span class="gr-label-angle" aria-live="polite"></span>
  `;
  element.appendChild(controls);
  element.style.transform = `translate(-50%, -50%) rotate(${angle}deg)`;
  return L.divIcon({
    className: 'gr-map-label-anchor',
    html: element,
    iconSize: [1, 1],
    iconAnchor: [0, 0],
  });
}

function boxesIntersect(first, second, padding = 3) {
  return first.left < second.right + padding && first.right + padding > second.left &&
    first.top < second.bottom + padding && first.bottom + padding > second.top;
}

function measureLabelBox(text, className, fontSize, angle, point) {
  const widthFactor = className === 'gr-edge-label' ? 0.62 : 0.56;
  const maxWidth = className === 'gr-edge-label' ? 230 : 160;
  const width = Math.min(maxWidth, Math.max(20, text.length * fontSize * widthFactor + 12));
  const height = fontSize * 1.3 + (className === 'gr-edge-label' ? 4 : 6);
  const radians = (angle * Math.PI) / 180;
  const rotatedWidth = Math.abs(width * Math.cos(radians)) + Math.abs(height * Math.sin(radians));
  const rotatedHeight = Math.abs(width * Math.sin(radians)) + Math.abs(height * Math.cos(radians));
  return {
    left: point.x - rotatedWidth / 2,
    right: point.x + rotatedWidth / 2,
    top: point.y - rotatedHeight / 2,
    bottom: point.y + rotatedHeight / 2,
  };
}

function findLabelPosition(map, anchor, basePosition, descriptor) {
  const basePoint = map.latLngToLayerPoint(basePosition);
  const candidates = [[0, 0]];
  const directions = [
    [1, -1], [1, 1], [-1, 0], [0, -1], [-1, -1], [1, 0], [0, 1], [-1, 1],
  ];
  [28, 44, 60, 78, 98, 122].forEach((radius) => {
    directions.forEach(([dx, dy]) => {
      const length = Math.hypot(dx, dy) || 1;
      candidates.push([(dx / length) * radius, (dy / length) * radius]);
    });
  });

  for (const [dx, dy] of candidates) {
    const point = L.point(basePoint.x + dx, basePoint.y + dy);
    const box = measureLabelBox(descriptor.text, descriptor.className, descriptor.fontSize, descriptor.angle, point);
    if (!registry.occupiedLabelBoxes.some((occupied) => boxesIntersect(box, occupied))) {
      registry.occupiedLabelBoxes.push(box);
      return {
        position: map.layerPointToLatLng(point),
        displaced: Math.hypot(point.x - basePoint.x, point.y - basePoint.y) > 2,
      };
    }
  }

  const fallbackPoint = L.point(basePoint.x + 122, basePoint.y - 122);
  const fallbackBox = measureLabelBox(descriptor.text, descriptor.className, descriptor.fontSize, descriptor.angle, fallbackPoint);
  registry.occupiedLabelBoxes.push(fallbackBox);
  return { position: map.layerPointToLatLng(fallbackPoint), displaced: true };
}

function startLabelRotation(marker, labelElement, onAngleChange) {
  const handle = labelElement.querySelector('.gr-label-rotate-handle');
  const angleReadout = labelElement.querySelector('.gr-label-angle');
  if (!handle) return;

  L.DomEvent.disableClickPropagation(handle);
  L.DomEvent.disableScrollPropagation(handle);
  handle.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    event.stopPropagation();
    const icon = marker.getElement();
    const bounds = icon.getBoundingClientRect();
    const centerX = bounds.left + bounds.width / 2;
    const centerY = bounds.top + bounds.height / 2;
    const initialAngle = Number(labelElement.dataset.angle || 0);
    const startPointerAngle = (Math.atan2(event.clientY - centerY, event.clientX - centerX) * 180) / Math.PI;
    try {
      handle.setPointerCapture(event.pointerId);
    } catch (error) {
      handle.dataset.pointerCaptureUnavailable = 'true';
    }
    const onPointerMove = (moveEvent) => {
      const pointerAngle = (Math.atan2(moveEvent.clientY - centerY, moveEvent.clientX - centerX) * 180) / Math.PI;
      const angle = ((initialAngle + pointerAngle - startPointerAngle) % 360 + 360) % 360;
      labelElement.dataset.angle = String(angle);
      labelElement.style.transform = `translate(-50%, -50%) rotate(${angle}deg)`;
      if (angleReadout) angleReadout.textContent = `${Math.round(angle)}°`;
    };
    const onPointerUp = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      onAngleChange(Number(labelElement.dataset.angle || 0));
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
  });
}

/** Reserve the visible graph vertices before laying out any label markers. */
export function beginLabelLayout(routes, vertexSize = 32) {
  const { map } = registry;
  registry.occupiedLabelBoxes = [];
  registry.vertexCollisionBoxes = [];
  registry.pendingLabelLayout = [];
  if (!map) return;
  const containerRect = map.getContainer().getBoundingClientRect();
  routes.forEach((route) => route.vertices.forEach((vertex) => {
    const point = map.latLngToContainerPoint([vertex.lat, vertex.lng]);
    const half = vertexSize / 2 + 3;
    registry.vertexCollisionBoxes.push({
      left: point.x + containerRect.left - half,
      right: point.x + containerRect.left + half,
      top: point.y + containerRect.top - half,
      bottom: point.y + containerRect.top + half,
    });
  }));
  registry.occupiedLabelBoxes = [];
}

/** Correct estimated positions using the actual rotated Leaflet DOM boxes. */
export function completeLabelLayout(scheduleFontPass = true) {
  const { map } = registry;
  if (!map) return;
  const pending = registry.pendingLabelLayout.slice();
  registry.occupiedLabelBoxes = registry.vertexCollisionBoxes.slice();

  pending.forEach((entry) => {
    const element = entry.marker.getElement()?.querySelector('.gr-rotatable-label');
    if (!element) return;
    const initial = element.getBoundingClientRect();
    let box = { left: initial.left, right: initial.right, top: initial.top, bottom: initial.bottom };
    if (!entry.savedPosition && registry.occupiedLabelBoxes.some((occupied) => boxesIntersect(box, occupied))) {
      const containerRect = map.getContainer().getBoundingClientRect();
      const initialPoint = map.latLngToLayerPoint(entry.marker.getLatLng());
      const directions = [[1, -1], [1, 1], [-1, 0], [0, -1], [-1, -1], [1, 0], [0, 1], [-1, 1]];
      let found = false;
      for (const radius of [24, 38, 54, 72, 94, 120, 150, 182, 218, 258, 302, 350, 400]) {
        for (const [dx, dy] of directions) {
          const length = Math.hypot(dx, dy) || 1;
          const point = L.point(initialPoint.x + (dx / length) * radius, initialPoint.y + (dy / length) * radius);
          const containerPoint = map.layerPointToContainerPoint(point);
          const screenX = containerPoint.x + containerRect.left;
          const screenY = containerPoint.y + containerRect.top;
          const candidate = {
            left: screenX - initial.width / 2,
            right: screenX + initial.width / 2,
            top: screenY - initial.height / 2,
            bottom: screenY + initial.height / 2,
          };
          if (registry.occupiedLabelBoxes.some((occupied) => boxesIntersect(candidate, occupied))) continue;
          entry.marker.setLatLng(map.layerPointToLatLng(point));
          entry.syncLeader(entry.marker.getLatLng(), true);
          box = candidate;
          found = true;
          break;
        }
        if (found) break;
      }
    }
    registry.occupiedLabelBoxes.push(box);
  });
  if (scheduleFontPass && document.fonts?.ready && !registry.fontLayoutScheduled) {
    registry.fontLayoutScheduled = true;
    document.fonts.ready.then(() => {
      registry.fontLayoutScheduled = false;
      completeLabelLayout(false);
    });
  }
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
  const leaderLineLayer = registry.leaderLineLayers[route.id];
  const labels = [];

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
      labels.push({
        kind: 'vertex',
        id: vertex.id,
        index,
        text: vertex.name || label,
        className: 'gr-vertex-name-label',
        fontSize: vertexLabelSize,
        anchor: L.latLng(vertex.lat, vertex.lng),
        basePosition: labelPosition(map, vertex.lat, vertex.lng, offset),
        savedPosition: Number.isFinite(vertex.labelLat) && Number.isFinite(vertex.labelLng),
        position: Number.isFinite(vertex.labelLat) && Number.isFinite(vertex.labelLng)
          ? L.latLng(vertex.labelLat, vertex.labelLng)
          : null,
        angle: Number.isFinite(vertex.labelAngle) ? vertex.labelAngle : 0,
      });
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
    const angle = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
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
      labels.push({
        kind: 'edge',
        id: index,
        index,
        text: labelText,
        className: 'gr-edge-label',
        fontSize: edgeLabelSize,
        anchor: L.latLng(latlngs[midIndex][0], latlngs[midIndex][1]),
        basePosition: defaultPosition,
        savedPosition: Number.isFinite(edge.labelLat) && Number.isFinite(edge.labelLng),
        position: Number.isFinite(edge.labelLat) && Number.isFinite(edge.labelLng)
          ? L.latLng(edge.labelLat, edge.labelLng)
          : null,
        angle: Number.isFinite(edge.labelAngle) ? edge.labelAngle : angle,
      });
    }
  });

  labels.forEach((descriptor) => {
    const layout = descriptor.savedPosition
      ? { position: descriptor.position, displaced: false }
      : findLabelPosition(map, descriptor.anchor, descriptor.basePosition, descriptor);
    const position = layout.position;
    if (descriptor.savedPosition) {
      const point = map.latLngToLayerPoint(position);
      const box = measureLabelBox(descriptor.text, descriptor.className, descriptor.fontSize, descriptor.angle, point);
      registry.occupiedLabelBoxes.push(box);
    }
    const anchorPoint = map.latLngToLayerPoint(descriptor.anchor);
    const positionPoint = map.latLngToLayerPoint(position);
    const needsLeader = layout.displaced || anchorPoint.distanceTo(positionPoint) > 30;
    let leaderLine = null;
    if (needsLeader) {
      leaderLine = L.polyline([descriptor.anchor, position], {
        color: route.color,
        weight: 1,
        opacity: 0.75,
        dashArray: '3 4',
        interactive: false,
      });
      leaderLine.addTo(leaderLineLayer);
    }

    const layer = descriptor.kind === 'vertex' ? vertexLabelLayer : edgeLabelLayer;
    const marker = L.marker(position, {
      icon: labelIcon(descriptor.text, descriptor.className, descriptor.fontSize, route.color, descriptor.angle),
      draggable: true,
      keyboard: false,
      riseOnHover: true,
      zIndexOffset: 1000,
    });
    const syncLeader = (position, force = false) => {
      const anchorPoint = map.latLngToLayerPoint(descriptor.anchor);
      const positionPoint = map.latLngToLayerPoint(position);
      if (!leaderLine && (force || anchorPoint.distanceTo(positionPoint) > 30)) {
        leaderLine = L.polyline([descriptor.anchor, position], {
          color: route.color,
          weight: 1,
          opacity: 0.75,
          dashArray: '3 4',
          interactive: false,
        });
        leaderLine.addTo(leaderLineLayer);
      } else if (leaderLine) {
        leaderLine.setLatLngs([descriptor.anchor, position]);
      }
    };
    marker.on('move', (event) => syncLeader(event.latlng));
    marker.on('dragend', (event) => {
      const pos = event.target.getLatLng();
      if (descriptor.kind === 'vertex') {
        onVertexLabelDragEnd(route.id, descriptor.id, pos.lat, pos.lng, descriptor.angle);
      } else {
        onEdgeLabelDragEnd(route.id, descriptor.index, pos.lat, pos.lng, descriptor.angle);
      }
    });
    marker.on('add', () => {
      const element = marker.getElement()?.querySelector('.gr-rotatable-label');
      if (!element) return;
      if (element.dataset.rotationBound === 'true') return;
      element.dataset.rotationBound = 'true';
      startLabelRotation(marker, element, (angle) => {
        descriptor.angle = angle;
        const pos = marker.getLatLng();
        if (descriptor.kind === 'vertex') {
          onVertexLabelDragEnd(route.id, descriptor.id, pos.lat, pos.lng, angle);
        } else {
          onEdgeLabelDragEnd(route.id, descriptor.index, pos.lat, pos.lng, angle);
        }
      });
    });
    marker.addTo(layer);
    registry.pendingLabelLayout.push({ marker, savedPosition: descriptor.savedPosition, syncLeader });
  });
}

/** Attach a route's layers to the map (used by filter-mode switching). */
export function showRoute(routeId) {
  ensureRouteLayers(routeId);
  const { map } = registry;
  if (!map) return;
  [registry.markerLayers[routeId], registry.vertexLabelLayers[routeId], registry.polylineLayers[routeId], registry.edgeLabelLayers[routeId], registry.leaderLineLayers[routeId]].forEach(
    (layer) => {
      if (layer && !map.hasLayer(layer)) layer.addTo(map);
    }
  );
}

/** Detach a route's layers from the map without destroying them. */
export function hideRoute(routeId) {
  const { map } = registry;
  if (!map) return;
  [registry.markerLayers[routeId], registry.vertexLabelLayers[routeId], registry.polylineLayers[routeId], registry.edgeLabelLayers[routeId], registry.leaderLineLayers[routeId]].forEach(
    (layer) => {
      if (layer && map.hasLayer(layer)) map.removeLayer(layer);
    }
  );
}

export function fitToRoute(route) {
  const { map } = registry;
  if (!map || !route.vertices.length) return;
  const fullBounds = getRouteFullBounds(route) || L.latLngBounds(route.vertices.map((v) => [v.lat, v.lng]));
  map.fitBounds(fullBounds, { padding: [36, 36], maxZoom: 16 });
}

export function fitToAllRoutes(routes) {
  const { map } = registry;
  const allVertices = routes.flatMap((r) => r.vertices);
  if (!map || !allVertices.length) return;
  const bounds = L.latLngBounds(allVertices.map((v) => [v.lat, v.lng]));
  map.fitBounds(bounds, { padding: [36, 36], maxZoom: 16 });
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

function loadImageFromDataUrl(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Gagal memproses hasil tangkapan peta.'));
    img.src = dataUrl;
  });
}

function getRouteTotalDistanceKm(route) {
  if (!route) return 0;
  if (Number.isFinite(route.totalDistanceKm)) return route.totalDistanceKm;
  return (route.edges || []).reduce((sum, edge) => sum + (Number(edge.distanceKm) || 0), 0);
}

function getRouteFullBounds(route) {
  const points = [];
  (route?.vertices || []).forEach((v) => points.push([v.lat, v.lng]));
  (route?.edges || []).forEach((edge) => {
    if (Array.isArray(edge.geometry)) {
      edge.geometry.forEach((pt) => points.push(pt));
    }
  });
  return points.length ? L.latLngBounds(points) : null;
}

/**
 * Export the current map at high-resolution A4 portrait dimensions (2250 x 3180 px)
 * and restore its view. Automatically zooms in (~1.5x closer) and stitches Top + Bottom
 * slices seamlessly when route > 10 km.
 */
export async function exportMapPng(route, onStatus = () => {}) {
  const { map, tileDark, tileLight } = registry;
  const container = document.getElementById('gr-map');
  if (!map || !container) throw new Error('Peta belum siap untuk diekspor.');

  const originalStyle = container.getAttribute('style');
  const originalCenter = map.getCenter();
  const originalZoom = map.getZoom();
  const tileLayer = map.hasLayer(tileLight) ? tileLight : tileDark;
  const totalDistanceKm = getRouteTotalDistanceKm(route);
  const fullBounds = getRouteFullBounds(route);

  const zoomControl = container.querySelector('.leaflet-control-zoom');
  const attributionControl = container.querySelector('.leaflet-control-attribution');
  const originalZoomDisplay = zoomControl ? zoomControl.style.display : '';
  const originalAttrDisplay = attributionControl ? attributionControl.style.display : '';
  if (zoomControl) zoomControl.style.display = 'none';

  const applyBoxSize = (w, h) => {
    Object.assign(container.style, {
      position: 'fixed',
      top: '0px',
      left: '0px',
      right: 'auto',
      bottom: 'auto',
      width: `${w}px`,
      height: `${h}px`,
      minWidth: `${w}px`,
      maxWidth: `${w}px`,
      minHeight: `${h}px`,
      maxHeight: `${h}px`,
      zIndex: '9999',
      flex: 'none',
    });
    map.invalidateSize({ animate: false });
  };

  const captureAtView = async (centerLatLng, zoomLevel, w, h, pixelRatio, hideAttribution = false) => {
    if (attributionControl) {
      attributionControl.style.display = hideAttribution ? 'none' : originalAttrDisplay;
    }
    applyBoxSize(w, h);
    map.setView(centerLatLng, zoomLevel, { animate: false });

    await new Promise((resolve) => setTimeout(resolve, 240));
    await waitForMapTiles(tileLayer);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    return toPng(container, {
      pixelRatio,
      cacheBust: true,
      backgroundColor: '#ffffff',
    });
  };

  try {
    if (totalDistanceKm > 10 && fullBounds && (route?.vertices?.length || 0) >= 2) {
      // 2 potongan 900x636 = 900x1272 CSS px (tepat rasio A4 Portrait 1 : 1.414)
      // Dengan pixelRatio 2.5 -> hasil akhir tajam 2250 x 3180 px
      const sliceW = 900;
      const sliceH = 636;

      applyBoxSize(sliceW, sliceH);
      const actualW = container.clientWidth || sliceW;
      const actualH = container.clientHeight || sliceH;
      const fullA4Height = actualH * 2;

      // Hitung zoom presisi agar seluruh rute + label ujung V1..Vn muat di bidang 900x1272
      const nw12 = map.project(fullBounds.getNorthWest(), 12);
      const se12 = map.project(fullBounds.getSouthEast(), 12);
      const spanX12 = Math.max(1, se12.x - nw12.x);
      const spanY12 = Math.max(1, se12.y - nw12.y);

      const usableW = Math.max(200, actualW - 220);
      const usableH = Math.max(300, fullA4Height - 210);
      const rawZoom = 12 + Math.log2(Math.min(usableW / spanX12, usableH / spanY12));
      const targetZoom = Math.min(16.5, Math.max(11, Math.round(rawZoom * 20) / 20));

      const routeCenter = fullBounds.getCenter();
      const centerPx = map.project(routeCenter, targetZoom);

      // Tata posisi label satu kali pada titik tengah rute sebelum memotret atas & bawah
      map.setView(routeCenter, targetZoom, { animate: false });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      completeLabelLayout(false);

      const topCenter = map.unproject(L.point(centerPx.x, centerPx.y - actualH / 2), targetZoom);
      const bottomCenter = map.unproject(L.point(centerPx.x, centerPx.y + actualH / 2), targetZoom);

      onStatus(`Merender peta A4 tajam (zoom ${targetZoom.toFixed(2)})...`);
      const topDataUrl = await captureAtView(topCenter, targetZoom, actualW, actualH, 2.5, true);
      const bottomDataUrl = await captureAtView(bottomCenter, targetZoom, actualW, actualH, 2.5, false);

      const [topImg, bottomImg] = await Promise.all([
        loadImageFromDataUrl(topDataUrl),
        loadImageFromDataUrl(bottomDataUrl),
      ]);

      const canvas = document.createElement('canvas');
      canvas.width = topImg.width;
      canvas.height = topImg.height + bottomImg.height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(topImg, 0, 0);
      ctx.drawImage(bottomImg, 0, topImg.height);

      return canvas.toDataURL('image/png');
    }

    // Mode 1 bingkai standar jika jarak rute <= 10 km (900x1272 @ 2.5x = 2250x3180 px)
    applyBoxSize(900, 1272);
    if (fullBounds) {
      map.fitBounds(fullBounds.pad(0.08), { padding: [36, 36], maxZoom: 16, animate: false });
    }
    await new Promise((resolve) => setTimeout(resolve, 220));
    await waitForMapTiles(tileLayer);
    completeLabelLayout(false);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    return await toPng(container, {
      pixelRatio: 2.5,
      cacheBust: true,
      backgroundColor: '#ffffff',
    });
  } finally {
    if (zoomControl) zoomControl.style.display = originalZoomDisplay;
    if (attributionControl) attributionControl.style.display = originalAttrDisplay;
    if (originalStyle === null) container.removeAttribute('style');
    else container.setAttribute('style', originalStyle);
    map.setView(originalCenter, originalZoom, { animate: false });
    map.invalidateSize({ animate: false });
    requestAnimationFrame(() => completeLabelLayout(false));
  }
}

export function nextRequestVersion(routeId) {
  registry.requestVersion[routeId] = (registry.requestVersion[routeId] || 0) + 1;
  return registry.requestVersion[routeId];
}

export function isCurrentRequest(routeId, version) {
  return registry.requestVersion[routeId] === version;
}