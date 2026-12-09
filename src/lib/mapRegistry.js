// ---------------------------------------------------------------------------
// mapRegistry.js
//
// Holds every Leaflet instance outside Alpine's reactive Proxy.
// ---------------------------------------------------------------------------

import L from "leaflet";
import "leaflet-rotate";
import { toPng } from "html-to-image";

export const registry = {
  map: null,
  tileDark: null,
  tileLight: null,
  markerLayers: {},
  vertexLabelLayers: {},
  polylineLayers: {},
  edgeLabelLayers: {},
  leaderLineLayers: {},
  markerIndex: {},
  requestVersion: {},
  occupiedLabelBoxes: [],
  vertexCollisionBoxes: [],
  pendingLabelLayout: [],
  fontLayoutScheduled: false,
  bearing: 0,
};

export const TILE_LIGHT_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
export const TILE_DARK_URL =
  "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}";

const TILE_ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; Esri';

export const EDGE_SEGMENT_COLORS = [
  "#ef4444", // Merah
  "#3b82f6", // Biru
  "#eab308", // Kuning
  "#a855f7", // Ungu
  "#f97316", // Orange
  "#22c55e", // Hijau
  "#ec4899", // Pink
  "#92400e", // Coklat
  "#4f46e5", // Nila
  "#94a3b8", // Abu-abu
];

function resolveEdgeColor(routeColor, edgeIndex, multiColorEdges) {
  if (!multiColorEdges) return routeColor;
  return EDGE_SEGMENT_COLORS[edgeIndex % EDGE_SEGMENT_COLORS.length];
}

function normalizeBearing(degrees) {
  const value = Number(degrees);

  if (!Number.isFinite(value)) return 0;

  return ((value % 360) + 360) % 360;
}

export function initMap(
  elementId,
  center,
  zoom,
  mapStyle,
  onMapClick,
  onBearingChange,
) {
  if (registry.map) return registry.map;

  const map = L.map(elementId, {
    center,
    zoom,
    zoomSnap: 0.05,
    zoomDelta: 0.5,
    zoomControl: true,
    attributionControl: true,
    preferCanvas: false,
    rotate: true,
    bearing: 0,
    rotateControl: false,
    touchRotate: true,
  });

  map.on("rotate", () => {
    const bearing = normalizeBearing(
      typeof map.getBearing === "function"
        ? map.getBearing()
        : registry.bearing,
    );

    registry.bearing = bearing;

    if (typeof onBearingChange === "function") {
      onBearingChange(bearing);
    }
  });

  registry.tileDark = L.tileLayer(TILE_DARK_URL, {
    attribution: TILE_ATTRIBUTION,
    maxZoom: 20,
    subdomains: "abcd",
    crossOrigin: true,
  });
  registry.tileLight = L.tileLayer(TILE_LIGHT_URL, {
    attribution: TILE_ATTRIBUTION,
    maxZoom: 20,
    subdomains: "abcd",
    crossOrigin: true,
  });

  (mapStyle === "light" ? registry.tileLight : registry.tileDark).addTo(map);

  map.on("click", (e) => {
    if (typeof onMapClick === "function") {
      onMapClick(e.latlng.lat, e.latlng.lng);
    }
  });

  registry.map = map;

  registry.bearing = normalizeBearing(
    typeof map.getBearing === "function" ? map.getBearing() : registry.bearing,
  );

  setTimeout(() => map.invalidateSize(), 0);
  setTimeout(() => map.invalidateSize(), 250);

  return map;
}

export function setMapStyle(mapStyle) {
  if (!registry.map) return;
  const { map, tileDark, tileLight } = registry;
  if (mapStyle === "light") {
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
  if (!registry.markerLayers[routeId])
    registry.markerLayers[routeId] = L.layerGroup();
  if (!registry.polylineLayers[routeId])
    registry.polylineLayers[routeId] = L.layerGroup();
  if (!registry.edgeLabelLayers[routeId])
    registry.edgeLabelLayers[routeId] = L.layerGroup();
  if (!registry.vertexLabelLayers[routeId])
    registry.vertexLabelLayers[routeId] = L.layerGroup();
  if (!registry.leaderLineLayers[routeId])
    registry.leaderLineLayers[routeId] = L.layerGroup();
}

export function destroyRouteLayers(routeId) {
  const { map } = registry;
  [
    registry.markerLayers,
    registry.vertexLabelLayers,
    registry.polylineLayers,
    registry.edgeLabelLayers,
    registry.leaderLineLayers,
  ].forEach((bucket) => {
    const layer = bucket[routeId];
    if (layer) {
      if (map && map.hasLayer(layer)) map.removeLayer(layer);
      layer.clearLayers();
      delete bucket[routeId];
    }
  });
  Object.keys(registry.markerIndex).forEach((markerId) => {
    if (markerId.startsWith(routeId + "::")) {
      delete registry.markerIndex[markerId];
    }
  });
}

function vertexDivIcon(color, label, isActive, size = 32) {
  const fontSize = Math.max(9, Math.round(size * 0.4));

  return L.divIcon({
    className: "gr-vertex-marker-anchor",
    html: `<div class="gr-vertex-marker flex aspect-square items-center justify-center rounded-full border-2 border-white/90 bg-current shadow-lg font-mono font-bold text-slate-950 cursor-grab active:cursor-grabbing" style="position:relative;width:${size}px;height:${size}px;font-size:${fontSize}px;background:${color};border-radius:9999px;box-sizing:border-box;${
      isActive
        ? "outline:3px solid rgba(255,255,255,0.7);outline-offset:2px;"
        : ""
    }">${label}</div>`,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
  });
}

function vertexLabelOffset(map, vertices, index, vertexSize) {
  const current = map.latLngToContainerPoint([
    vertices[index].lat,
    vertices[index].lng,
  ]);
  const previous = vertices[index - 1];
  const next = vertices[index + 1];
  const from = previous
    ? map.latLngToContainerPoint([previous.lat, previous.lng])
    : current;
  const to = next ? map.latLngToContainerPoint([next.lat, next.lng]) : current;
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
  const start = map.latLngToContainerPoint(
    latlngs[Math.max(0, middleIndex - 1)],
  );
  const end = map.latLngToContainerPoint(
    latlngs[Math.min(latlngs.length - 1, middleIndex + 1)],
  );
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy) || 1;
  return [(-dy / length) * distance * side, (dx / length) * distance * side];
}

function labelPosition(map, lat, lng, offset) {
  const point = map.latLngToContainerPoint([lat, lng]);
  return map.containerPointToLatLng([point.x + offset[0], point.y + offset[1]]);
}

function labelIcon(content, className, fontSize, color, angle = 0) {
  const element = document.createElement("span");
  element.className = "gr-rotatable-label";
  element.style.fontSize = `${fontSize}px`;
  element.style.setProperty("--edge-color", color);
  element.dataset.angle = String(angle);

  const box = document.createElement("span");
  box.className = className;

  const text = document.createElement("span");
  text.className = "gr-label-text";
  text.textContent = content;
  box.appendChild(text);
  element.appendChild(box);

  const controls = document.createElement("span");
  controls.className = "gr-label-rotate-controls";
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
    className: "gr-map-label-anchor",
    html: element,
    iconSize: [1, 1],
    iconAnchor: [0, 0],
  });
}

function boxesIntersect(first, second, padding = 3) {
  return (
    first.left < second.right + padding &&
    first.right + padding > second.left &&
    first.top < second.bottom + padding &&
    first.bottom + padding > second.top
  );
}

function measureLabelBox(text, className, fontSize, angle, point) {
  const widthFactor = className === "gr-edge-label" ? 0.62 : 0.56;
  const maxWidth = className === "gr-edge-label" ? 230 : 160;
  const width = Math.min(
    maxWidth,
    Math.max(20, text.length * fontSize * widthFactor + 12),
  );
  const height = fontSize * 1.3 + (className === "gr-edge-label" ? 4 : 6);
  const radians = (angle * Math.PI) / 180;
  const rotatedWidth =
    Math.abs(width * Math.cos(radians)) + Math.abs(height * Math.sin(radians));
  const rotatedHeight =
    Math.abs(width * Math.sin(radians)) + Math.abs(height * Math.cos(radians));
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
    [1, -1],
    [1, 1],
    [-1, 0],
    [0, -1],
    [-1, -1],
    [1, 0],
    [0, 1],
    [-1, 1],
  ];
  [28, 44, 60, 78, 98, 122].forEach((radius) => {
    directions.forEach(([dx, dy]) => {
      const length = Math.hypot(dx, dy) || 1;
      candidates.push([(dx / length) * radius, (dy / length) * radius]);
    });
  });

  for (const [dx, dy] of candidates) {
    const point = L.point(basePoint.x + dx, basePoint.y + dy);
    const box = measureLabelBox(
      descriptor.text,
      descriptor.className,
      descriptor.fontSize,
      descriptor.angle,
      point,
    );
    if (
      !registry.occupiedLabelBoxes.some((occupied) =>
        boxesIntersect(box, occupied),
      )
    ) {
      registry.occupiedLabelBoxes.push(box);
      return {
        position: map.layerPointToLatLng(point),
        displaced: Math.hypot(point.x - basePoint.x, point.y - basePoint.y) > 2,
      };
    }
  }

  const fallbackPoint = L.point(basePoint.x + 122, basePoint.y - 122);
  const fallbackBox = measureLabelBox(
    descriptor.text,
    descriptor.className,
    descriptor.fontSize,
    descriptor.angle,
    fallbackPoint,
  );
  registry.occupiedLabelBoxes.push(fallbackBox);
  return { position: map.layerPointToLatLng(fallbackPoint), displaced: true };
}

function startLabelRotation(marker, labelElement, onAngleChange) {
  const handle = labelElement.querySelector(".gr-label-rotate-handle");
  const angleReadout = labelElement.querySelector(".gr-label-angle");
  if (!handle) return;

  L.DomEvent.disableClickPropagation(handle);
  L.DomEvent.disableScrollPropagation(handle);
  handle.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    event.stopPropagation();
    const icon = marker.getElement();
    if (!icon) return;
    const bounds = icon.getBoundingClientRect();
    const centerX = bounds.left + bounds.width / 2;
    const centerY = bounds.top + bounds.height / 2;
    const initialAngle = Number(labelElement.dataset.angle || 0);
    const startPointerAngle =
      (Math.atan2(event.clientY - centerY, event.clientX - centerX) * 180) /
      Math.PI;
    try {
      handle.setPointerCapture(event.pointerId);
    } catch {
      handle.dataset.pointerCaptureUnavailable = "true";
    }
    const onPointerMove = (moveEvent) => {
      const pointerAngle =
        (Math.atan2(moveEvent.clientY - centerY, moveEvent.clientX - centerX) *
          180) /
        Math.PI;
      const angle =
        (((initialAngle + pointerAngle - startPointerAngle) % 360) + 360) % 360;
      labelElement.dataset.angle = String(angle);
      labelElement.style.transform = `translate(-50%, -50%) rotate(${angle}deg)`;
      if (angleReadout) angleReadout.textContent = `${Math.round(angle)}°`;
    };
    const onPointerUp = () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      onAngleChange(Number(labelElement.dataset.angle || 0));
    };
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
  });
}

export function beginLabelLayout(routes, vertexSize = 32) {
  const { map } = registry;
  registry.occupiedLabelBoxes = [];
  registry.vertexCollisionBoxes = [];
  registry.pendingLabelLayout = [];
  if (!map) return;
  const containerRect = map.getContainer().getBoundingClientRect();
  routes.forEach((route) =>
    route.vertices.forEach((vertex) => {
      const point = map.latLngToContainerPoint([vertex.lat, vertex.lng]);
      const half = vertexSize / 2 + 3;
      registry.vertexCollisionBoxes.push({
        left: point.x + containerRect.left - half,
        right: point.x + containerRect.left + half,
        top: point.y + containerRect.top - half,
        bottom: point.y + containerRect.top + half,
      });
    }),
  );
  registry.occupiedLabelBoxes = [];
}

export function completeLabelLayout(scheduleFontPass = true) {
  const { map } = registry;
  if (!map) return;
  const pending = registry.pendingLabelLayout.slice();
  registry.occupiedLabelBoxes = registry.vertexCollisionBoxes.slice();

  pending.forEach((entry) => {
    const element = entry.marker
      .getElement()
      ?.querySelector(".gr-rotatable-label");
    if (!element) return;
    const initial = element.getBoundingClientRect();
    let box = {
      left: initial.left,
      right: initial.right,
      top: initial.top,
      bottom: initial.bottom,
    };
    if (
      !entry.savedPosition &&
      registry.occupiedLabelBoxes.some((occupied) =>
        boxesIntersect(box, occupied),
      )
    ) {
      const containerRect = map.getContainer().getBoundingClientRect();
      const initialPoint = map.latLngToLayerPoint(entry.marker.getLatLng());
      const directions = [
        [1, -1],
        [1, 1],
        [-1, 0],
        [0, -1],
        [-1, -1],
        [1, 0],
        [0, 1],
        [-1, 1],
      ];
      let found = false;
      for (const radius of [
        24, 38, 54, 72, 94, 120, 150, 182, 218, 258, 302, 350, 400,
      ]) {
        for (const [dx, dy] of directions) {
          const length = Math.hypot(dx, dy) || 1;
          const point = L.point(
            initialPoint.x + (dx / length) * radius,
            initialPoint.y + (dy / length) * radius,
          );
          const containerPoint = map.layerPointToContainerPoint(point);
          const screenX = containerPoint.x + containerRect.left;
          const screenY = containerPoint.y + containerRect.top;
          const candidate = {
            left: screenX - initial.width / 2,
            right: screenX + initial.width / 2,
            top: screenY - initial.height / 2,
            bottom: screenY + initial.height / 2,
          };
          if (
            registry.occupiedLabelBoxes.some((occupied) =>
              boxesIntersect(candidate, occupied),
            )
          )
            continue;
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

  if (
    scheduleFontPass &&
    document.fonts?.ready &&
    !registry.fontLayoutScheduled
  ) {
    registry.fontLayoutScheduled = true;
    document.fonts.ready.then(() => {
      registry.fontLayoutScheduled = false;
      completeLabelLayout(false);
    });
  }
}

export function renderRoute(
  route,
  isActiveRoute,
  onDragEnd,
  onMarkerClick,
  vertexSize = 32,
  showVertexNames = true,
  edgeLabelMode = "both",
  vertexLabelSize = 8,
  edgeLabelSize = 8.5,
  onVertexLabelDragEnd = () => {},
  onEdgeLabelDragEnd = () => {},
  multiColorEdges = false,
) {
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
      title: `${vertex.name || label} (Klik untuk edit, seret untuk pindah)`,
    });
    marker.on("dragend", (e) => {
      const pos = e.target.getLatLng();
      onDragEnd(route.id, vertex.id, pos.lat, pos.lng);
    });
    marker.on("click", (e) => {
      L.DomEvent.stopPropagation(e);
      onMarkerClick(route.id, vertex.id);
    });

    const markerId = `${route.id}::${vertex.id}`;
    registry.markerIndex[markerId] = marker;
    marker.addTo(markerLayer);

    if (showVertexNames) {
      const offset = vertexLabelOffset(map, route.vertices, index, vertexSize);
      labels.push({
        kind: "vertex",
        id: vertex.id,
        index,
        text: vertex.name || label,
        className: "gr-vertex-name-label",
        fontSize: vertexLabelSize,
        anchor: L.latLng(vertex.lat, vertex.lng),
        basePosition: labelPosition(map, vertex.lat, vertex.lng, offset),
        savedPosition:
          Number.isFinite(vertex.labelLat) && Number.isFinite(vertex.labelLng),
        position:
          Number.isFinite(vertex.labelLat) && Number.isFinite(vertex.labelLng)
            ? L.latLng(vertex.labelLat, vertex.labelLng)
            : null,
        angle: Number.isFinite(vertex.labelAngle) ? vertex.labelAngle : 0,
      });
    }
  });

  (route.edges || []).forEach((edge, index) => {
    const geometry =
      edge.geometry && edge.geometry.length > 1 ? edge.geometry : null;
    const vFrom = route.vertices[index];
    const vTo = route.vertices[index + 1];
    if (!vFrom || !vTo) return;

    const latlngs = geometry || [
      [vFrom.lat, vFrom.lng],
      [vTo.lat, vTo.lng],
    ];

    // Tentukan warna segmen
    const edgeColor = resolveEdgeColor(route.color, index, multiColorEdges);

    // Efek glow tipis saat multiColorEdges aktif agar batas antar ruas lebih tegas
    if (multiColorEdges && isActiveRoute) {
      L.polyline(latlngs, {
        color: edgeColor,
        weight: 10,
        opacity: 0.22,
        interactive: false,
      }).addTo(polylineLayer);
    }

    const polyline = L.polyline(latlngs, {
      color: edgeColor,
      weight: isActiveRoute ? 5 : 3.5,
      opacity: isActiveRoute ? 0.95 : 0.6,
      dashArray: edge.fallback ? "6 6" : null,
    });
    polyline.addTo(polylineLayer);

    const midIndex = Math.floor(latlngs.length / 2);
    const startPoint = map.latLngToContainerPoint(
      latlngs[Math.max(0, midIndex - 1)],
    );
    const endPoint = map.latLngToContainerPoint(
      latlngs[Math.min(latlngs.length - 1, midIndex + 1)],
    );
    const dx = endPoint.x - startPoint.x;
    const dy = endPoint.y - startPoint.y;
    let angle = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
    if (angle > 90 && angle < 270) angle = (angle + 180) % 360;

    if (edgeLabelMode !== "hidden") {
      const streetName = (edge.streetName || "Jalan Penghubung").replace(
        /^Jalan\b/i,
        "Jl.",
      );
      const distance = `${edge.distanceKm.toFixed(2)} km`;
      const labelText =
        edgeLabelMode === "street"
          ? `e${index + 1} · ${streetName}`
          : edgeLabelMode === "weight"
            ? `e${index + 1}: ${distance}`
            : `e${index + 1}: ${distance} · ${streetName}`;
      const defaultPosition = labelPosition(
        map,
        latlngs[midIndex][0],
        latlngs[midIndex][1],
        // edgeLabelOffset(map, latlngs, midIndex, 18, index % 2 === 0 ? 1 : -1),
        edgeLabelOffset(map, latlngs, midIndex, 34, index % 2 === 0 ? 1 : -1),
      );
      labels.push({
        kind: "edge",
        id: index,
        index,
        color: edgeColor,
        text: labelText,
        className: "gr-edge-label",
        fontSize: edgeLabelSize,
        anchor: L.latLng(latlngs[midIndex][0], latlngs[midIndex][1]),
        basePosition: defaultPosition,
        savedPosition:
          Number.isFinite(edge.labelLat) && Number.isFinite(edge.labelLng),
        position:
          Number.isFinite(edge.labelLat) && Number.isFinite(edge.labelLng)
            ? L.latLng(edge.labelLat, edge.labelLng)
            : null,
        angle: Number.isFinite(edge.labelAngle) ? edge.labelAngle : angle,
      });
    }
  });

  labels.forEach((descriptor) => {
    const itemColor =
      descriptor.kind === "edge" ? descriptor.color : route.color;
    const layout = descriptor.savedPosition
      ? { position: descriptor.position, displaced: false }
      : findLabelPosition(
          map,
          descriptor.anchor,
          descriptor.basePosition,
          descriptor,
        );
    const position = layout.position;
    if (descriptor.savedPosition) {
      const point = map.latLngToLayerPoint(position);
      const box = measureLabelBox(
        descriptor.text,
        descriptor.className,
        descriptor.fontSize,
        descriptor.angle,
        point,
      );
      registry.occupiedLabelBoxes.push(box);
    }
    const anchorPoint = map.latLngToLayerPoint(descriptor.anchor);
    const positionPoint = map.latLngToLayerPoint(position);
    const needsLeader =
      // layout.displaced || anchorPoint.distanceTo(positionPoint) > 30;
      layout.displaced || anchorPoint.distanceTo(positionPoint) > 14;

      const leaderStyle = {
      color: "#0f172a",
      weight: 2, // Tebal solid seperti di gambar (sebelumnya 1)
      opacity: 0.92, // Tegas (sebelumnya 0.75)
      dashArray: null, // Garis sambung solid (sebelumnya "3 4")
      lineCap: "round",
      interactive: false,
    };

    let leaderLine = null;
    if (needsLeader) {
      leaderLine = L.polyline([descriptor.anchor, position], leaderStyle);
      leaderLine.addTo(leaderLineLayer);
    }

    // let leaderLine = null;
    // if (needsLeader) {
    //   leaderLine = L.polyline([descriptor.anchor, position], {
    //     color: itemColor,
    //     weight: 1,
    //     opacity: 0.75,
    //     dashArray: "3 4",
    //     interactive: false,
    //   });
    //   leaderLine.addTo(leaderLineLayer);
    // }

    const layer =
      descriptor.kind === "vertex" ? vertexLabelLayer : edgeLabelLayer;
    const marker = L.marker(position, {
      icon: labelIcon(
        descriptor.text,
        descriptor.className,
        descriptor.fontSize,
        itemColor,
        descriptor.angle,
      ),
      draggable: true,
      keyboard: false,
      riseOnHover: true,
      zIndexOffset: 1000,
    });
    // const syncLeader = (pos, force = false) => {
    //   const aPt = map.latLngToLayerPoint(descriptor.anchor);
    //   const pPt = map.latLngToLayerPoint(pos);
    //   if (!leaderLine && (force || aPt.distanceTo(pPt) > 30)) {
    //     leaderLine = L.polyline([descriptor.anchor, pos], {
    //       color: itemColor,
    //       weight: 1,
    //       opacity: 0.75,
    //       dashArray: "3 4",
    //       interactive: false,
    //     });
    //     leaderLine.addTo(leaderLineLayer);
    //   } else if (leaderLine) {
    //     leaderLine.setLatLngs([descriptor.anchor, pos]);
    //   }
    // };
    const syncLeader = (pos, force = false) => {
      const aPt = map.latLngToLayerPoint(descriptor.anchor);
      const pPt = map.latLngToLayerPoint(pos);
      if (!leaderLine && (force || aPt.distanceTo(pPt) > 14)) {
        leaderLine = L.polyline([descriptor.anchor, pos], leaderStyle);
        leaderLine.addTo(leaderLineLayer);
      } else if (leaderLine) {
        leaderLine.setLatLngs([descriptor.anchor, pos]);
      }
    };
    marker.on("move", (event) => syncLeader(event.latlng));
    marker.on("dragend", (event) => {
      const pos = event.target.getLatLng();
      if (descriptor.kind === "vertex") {
        onVertexLabelDragEnd(
          route.id,
          descriptor.id,
          pos.lat,
          pos.lng,
          descriptor.angle,
        );
      } else {
        onEdgeLabelDragEnd(
          route.id,
          descriptor.index,
          pos.lat,
          pos.lng,
          descriptor.angle,
        );
      }
    });
    marker.on("add", () => {
      const element = marker.getElement()?.querySelector(".gr-rotatable-label");
      if (!element || element.dataset.rotationBound === "true") return;
      element.dataset.rotationBound = "true";
      startLabelRotation(marker, element, (angle) => {
        descriptor.angle = angle;
        const pos = marker.getLatLng();
        if (descriptor.kind === "vertex") {
          onVertexLabelDragEnd(
            route.id,
            descriptor.id,
            pos.lat,
            pos.lng,
            angle,
          );
        } else {
          onEdgeLabelDragEnd(
            route.id,
            descriptor.index,
            pos.lat,
            pos.lng,
            angle,
          );
        }
      });
    });
    marker.addTo(layer);
    registry.pendingLabelLayout.push({
      marker,
      savedPosition: descriptor.savedPosition,
      syncLeader,
    });
  });
}

export function showRoute(routeId) {
  ensureRouteLayers(routeId);
  const { map } = registry;
  if (!map) return;
  [
    registry.markerLayers[routeId],
    registry.vertexLabelLayers[routeId],
    registry.polylineLayers[routeId],
    registry.edgeLabelLayers[routeId],
    registry.leaderLineLayers[routeId],
  ].forEach((layer) => {
    if (layer && !map.hasLayer(layer)) layer.addTo(map);
  });
}

export function hideRoute(routeId) {
  const { map } = registry;
  if (!map) return;
  [
    registry.markerLayers[routeId],
    registry.vertexLabelLayers[routeId],
    registry.polylineLayers[routeId],
    registry.edgeLabelLayers[routeId],
    registry.leaderLineLayers[routeId],
  ].forEach((layer) => {
    if (layer && map.hasLayer(layer)) map.removeLayer(layer);
  });
}

function getRoutePoints(route) {
  const points = [];
  (route?.vertices || []).forEach((v) => points.push([v.lat, v.lng]));
  (route?.edges || []).forEach((edge) => {
    if (Array.isArray(edge.geometry)) {
      edge.geometry.forEach((pt) => points.push(pt));
    }
  });
  return points;
}

/**
 * Rotasi vektor pada sistem koordinat layar:
 * +X = kanan
 * +Y = bawah
 *
 * Sudut positif berarti searah jarum jam.
 */
function rotateVector(x, y, rad) {
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  return {
    x: x * cos - y * sin,
    y: x * sin + y * cos,
  };
}

/**
 * Menghitung bounding box titik dalam koordinat layar terputar.
 *
 * Leaflet-rotate:
 * World/Mercator -> Screen : +bearing
 * Screen -> World/Mercator : -bearing
 */
function getRotatedScreenMetrics(
  map,
  points,
  referenceZoom,
  bearingDeg = getMapBearing(),
) {
  const validPoints = (points || []).filter(Boolean);

  if (!validPoints.length) {
    return {
      spanX: 1,
      spanY: 1,
      center: map.getCenter(),
    };
  }

  const bearing = normalizeBearing(bearingDeg);
  const screenRad = (bearing * Math.PI) / 180;

  // Gunakan titik pertama sebagai origin lokal agar
  // perhitungan lebih stabil daripada memutar koordinat
  // Mercator absolut yang nilainya sangat besar.
  const origin = map.project(validPoints[0], referenceZoom);

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  validPoints.forEach((point) => {
    const projected = map.project(point, referenceZoom);

    const dx = projected.x - origin.x;
    const dy = projected.y - origin.y;

    // World -> Screen menggunakan +bearing.
    const screen = rotateVector(dx, dy, screenRad);

    minX = Math.min(minX, screen.x);
    maxX = Math.max(maxX, screen.x);
    minY = Math.min(minY, screen.y);
    maxY = Math.max(maxY, screen.y);
  });

  const middleScreenX = (minX + maxX) / 2;
  const middleScreenY = (minY + maxY) / 2;

  // Screen -> World menggunakan -bearing.
  const middleWorld = rotateVector(middleScreenX, middleScreenY, -screenRad);

  const centerProjected = L.point(
    origin.x + middleWorld.x,
    origin.y + middleWorld.y,
  );

  return {
    spanX: Math.max(1, maxX - minX),
    spanY: Math.max(1, maxY - minY),
    center: map.unproject(centerProjected, referenceZoom),
  };
}

/**
 * Menghasilkan zoom yang tidak melebihi batas kemampuan peta.
 * Mengizinkan zoom lebih rendah dari 10 jika rute sangat panjang.
 */
function getSafeFittedZoom(map, rawZoom, requestedMaxZoom = 16) {
  const configuredMin = Number(map.getMinZoom?.());
  const configuredMax = Number(map.getMaxZoom?.());

  const minZoom = Number.isFinite(configuredMin) ? configuredMin : 0;

  const maxZoom = Math.min(
    requestedMaxZoom,
    Number.isFinite(configuredMax) ? configuredMax : requestedMaxZoom,
  );

  const clampedZoom = Math.max(minZoom, Math.min(maxZoom, rawZoom));

  const snap = Number(map.options?.zoomSnap);

  if (Number.isFinite(snap) && snap > 0) {
    const snappedZoom = Math.floor((clampedZoom + 1e-9) / snap) * snap;

    return Math.max(minZoom, Math.min(maxZoom, snappedZoom));
  }

  return clampedZoom;
}

/**
 * Fitting rute pada peta yang telah diputar.
 *
 * Padding berlaku pada setiap sisi layar.
 */
function fitPointsRotated(map, points, paddingPx = 48, maxZoom = 16) {
  if (!map || !points?.length) return;

  const size = map.getSize();

  const usableW = Math.max(100, size.x - paddingPx * 2);

  const usableH = Math.max(100, size.y - paddingPx * 2);

  const metrics = getRotatedScreenMetrics(map, points, 12, getMapBearing());

  const scale = Math.min(usableW / metrics.spanX, usableH / metrics.spanY);

  const rawZoom = 12 + Math.log2(Math.max(scale, 0.000001));

  const targetZoom = getSafeFittedZoom(map, rawZoom, maxZoom);

  map.setView(metrics.center, targetZoom, {
    animate: true,
  });
}

export function fitToRoute(route) {
  const { map } = registry;
  if (!map || !route?.vertices?.length) return;
  fitPointsRotated(map, getRoutePoints(route), 36, 16);
}

export function fitToAllRoutes(routes) {
  const { map } = registry;
  const points = routes.flatMap((r) => getRoutePoints(r));
  if (!map || !points.length) return;
  fitPointsRotated(map, points, 36, 16);
}

function waitForAnimationFrames(count = 2) {
  return new Promise((resolve) => {
    const next = () => {
      count -= 1;

      if (count <= 0) {
        resolve();
        return;
      }

      requestAnimationFrame(next);
    };

    requestAnimationFrame(next);
  });
}

/**
 * Menunggu tile, gambar, dan font sebelum proses toPng.
 */
async function waitForMapTiles(
  tileLayer,
  container = registry.map?.getContainer(),
) {
  await new Promise((resolve) => {
    let settled = false;
    let timeoutId;

    const finish = () => {
      if (settled) return;

      settled = true;

      tileLayer?.off("load", finish);
      clearTimeout(timeoutId);

      resolve();
    };

    timeoutId = setTimeout(finish, 12000);

    if (tileLayer?._loading) {
      tileLayer.once("load", finish);
    } else {
      waitForAnimationFrames(2).then(finish);
    }
  });

  // Tunggu gambar yang berada di dalam container peta.
  if (container) {
    const images = Array.from(container.querySelectorAll("img"));

    await Promise.all(
      images.map((img) => {
        if (img.complete) {
          return typeof img.decode === "function"
            ? img.decode().catch(() => {})
            : Promise.resolve();
        }

        return new Promise((resolve) => {
          let finished = false;
          let timeoutId;

          const finish = () => {
            if (finished) return;

            finished = true;

            clearTimeout(timeoutId);

            img.removeEventListener("load", finish);
            img.removeEventListener("error", finish);

            resolve();
          };

          img.addEventListener("load", finish, {
            once: true,
          });

          img.addEventListener("error", finish, {
            once: true,
          });

          timeoutId = setTimeout(finish, 5000);
        }).then(() => {
          return typeof img.decode === "function"
            ? img.decode().catch(() => {})
            : undefined;
        });
      }),
    );
  }

  // Tunggu font agar ukuran label tidak berubah ketika
  // html-to-image sedang melakukan cloning DOM.
  if (document.fonts?.ready) {
    await document.fonts.ready.catch(() => {});
  }

  await waitForAnimationFrames(2);
}

function loadImageFromDataUrl(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () =>
      reject(new Error("Gagal memproses hasil tangkapan peta."));
    img.src = dataUrl;
  });
}

function getRouteTotalDistanceKm(route) {
  if (!route) return 0;
  if (Number.isFinite(route.totalDistanceKm)) return route.totalDistanceKm;
  return (route.edges || []).reduce(
    (sum, edge) => sum + (Number(edge.distanceKm) || 0),
    0,
  );
}

/**
 * Memasukkan koordinat Leaflet atau array [lat, lng]
 * ke dalam kumpulan titik.
 */
function appendLatLngs(value, output) {
  if (!value) return;

  if (Array.isArray(value)) {
    // Format Leaflet: [latitude, longitude]
    if (
      value.length >= 2 &&
      Number.isFinite(Number(value[0])) &&
      Number.isFinite(Number(value[1]))
    ) {
      output.push(L.latLng(Number(value[0]), Number(value[1])));

      return;
    }

    value.forEach((item) => {
      appendLatLngs(item, output);
    });

    return;
  }

  if (
    typeof value === "object" &&
    Number.isFinite(value.lat) &&
    Number.isFinite(value.lng)
  ) {
    output.push(L.latLng(value.lat, value.lng));
  }
}

/**
 * Mengumpulkan koordinat dari layer Leaflet.
 * Mendukung Marker, Polyline, dan LayerGroup.
 */
function collectLayerPoints(layer, output) {
  if (!layer) return;

  if (typeof layer.getLatLng === "function") {
    appendLatLngs(layer.getLatLng(), output);
  }

  if (typeof layer.getLatLngs === "function") {
    appendLatLngs(layer.getLatLngs(), output);
  }

  if (typeof layer.eachLayer === "function") {
    layer.eachLayer((child) => {
      collectLayerPoints(child, output);
    });
  }
}

/**
 * Mengambil seluruh titik yang relevan untuk ekspor:
 * - Vertex rute
 * - Geometri polyline
 * - Posisi label yang tersimpan
 * - Posisi marker label yang sudah digeser
 * - Leader line
 *
 * Ini mencegah proses fitting hanya memperhitungkan
 * titik vertex dan mengabaikan label di luar rute.
 */
function getRouteExportPoints(route) {
  const points = [];

  if (!route) return points;

  (route.vertices || []).forEach((vertex) => {
    appendLatLngs([vertex.lat, vertex.lng], points);

    if (Number.isFinite(vertex.labelLat) && Number.isFinite(vertex.labelLng)) {
      appendLatLngs([vertex.labelLat, vertex.labelLng], points);
    }
  });

  (route.edges || []).forEach((edge) => {
    if (Array.isArray(edge.geometry)) {
      appendLatLngs(edge.geometry, points);
    }

    if (Number.isFinite(edge.labelLat) && Number.isFinite(edge.labelLng)) {
      appendLatLngs([edge.labelLat, edge.labelLng], points);
    }
  });

  const routeId = route.id;

  const buckets = [
    registry.markerLayers,
    registry.vertexLabelLayers,
    registry.polylineLayers,
    registry.edgeLabelLayers,
    registry.leaderLineLayers,
  ];

  buckets.forEach((bucket) => {
    collectLayerPoints(bucket[routeId], points);
  });

  return points;
}

/**
 * Menghitung pusat dan zoom untuk bingkai ekspor.
 */
function calculateExportView(
  map,
  points,
  width,
  height,
  bearing,
  marginPx = 140,
  maxZoom = 16.5,
) {
  if (!points?.length) {
    return {
      center: map.getCenter(),
      zoom: map.getZoom(),
    };
  }

  const metrics = getRotatedScreenMetrics(map, points, 12, bearing);

  const usableW = Math.max(100, width - marginPx * 2);

  const usableH = Math.max(100, height - marginPx * 2);

  const scale = Math.min(usableW / metrics.spanX, usableH / metrics.spanY);

  const rawZoom = 12 + Math.log2(Math.max(scale, 0.000001));

  return {
    center: metrics.center,
    zoom: getSafeFittedZoom(map, rawZoom, maxZoom),
  };
}

/**
 * Export the current map at high-resolution A4 portrait dimensions (2250 x 3180 px)
 * while preserving the active map bearing (0-360°).
 */
/**
 * Export peta dalam ukuran A4 portrait:
 *
 * 2250 x 3180 px
 *
 * Tampilan CSS:
 * 900 x 1272 px
 *
 * Pixel ratio:
 * 2.5
 *
 * Mendukung bearing 0-360 derajat.
 */
export async function exportMapPng(
  route,
  onStatus = () => {},
  bearingOverride = null,
  multiColorEdges = false,
) {
  const { map, tileDark, tileLight } = registry;
  const container = document.getElementById("gr-map");

  if (!map || !container) {
    throw new Error("Peta belum siap untuk diekspor.");
  }

  const totalDistanceKm = getRouteTotalDistanceKm(route);
  const vertices = route?.vertices || [];
  const allPoints = getRouteExportPoints(route);
  const useSplitTopBottom =
    totalDistanceKm > 10 && vertices.length >= 4 && allPoints.length > 1;

  // Gunakan kanvas virtual A4 lebih besar (1350x1908) saat >10km agar zoom tembus >=14 (ubin jalan detail)
  const A4_WIDTH = useSplitTopBottom ? 1350 : 900;
  const A4_HEIGHT = useSplitTopBottom ? 1908 : 1272;
  const PIXEL_RATIO = useSplitTopBottom ? 2 : 2.5;

  const originalStyle = container.getAttribute("style");
  const originalCenter = map.getCenter();
  const originalZoom = map.getZoom();
  const originalBearing = getMapBearing();

  const hasBearingOverride =
    bearingOverride !== null &&
    bearingOverride !== undefined &&
    Number.isFinite(Number(bearingOverride));

  const activeBearing = hasBearingOverride
    ? normalizeBearing(Number(bearingOverride))
    : originalBearing;

  const tileLayer = map.hasLayer(tileLight) ? tileLight : tileDark;

  const zoomControl = container.querySelector(".leaflet-control-zoom");
  const attributionControl = container.querySelector(
    ".leaflet-control-attribution",
  );
  const tilePane = container.querySelector(".leaflet-tile-pane");
  const overlayPane = container.querySelector(".leaflet-overlay-pane");
  const markerPane = container.querySelector(".leaflet-marker-pane");

  const originalZoomDisplay = zoomControl ? zoomControl.style.display : "";
  const originalAttrDisplay = attributionControl
    ? attributionControl.style.display
    : "";
  const originalTilePaneDisplay = tilePane ? tilePane.style.display : "";
  const originalOverlayPaneDisplay = overlayPane
    ? overlayPane.style.display
    : "";
  const originalMarkerPaneDisplay = markerPane ? markerPane.style.display : "";

  if (zoomControl) {
    zoomControl.style.display = "none";
  }

  // Matikan sementara animasi fade-in tile Leaflet agar tidak ada bagian peta yang terlihat pudar/putih
  const antiFadeStyle = document.createElement("style");
  antiFadeStyle.textContent = `
    #gr-map .leaflet-tile,
    #gr-map .leaflet-tile-container,
    #gr-map .leaflet-zoom-animated {
      transition: none !important;
      animation: none !important;
    }
    #gr-map .leaflet-tile-loaded {
      opacity: 1 !important;
    }
  `;
  document.head.appendChild(antiFadeStyle);

  const applyBoxSize = (width, height) => {
    Object.assign(container.style, {
      position: "fixed",
      top: "0px",
      left: "0px",
      right: "auto",
      bottom: "auto",
      width: `${width}px`,
      height: `${height}px`,
      minWidth: `${width}px`,
      maxWidth: `${width}px`,
      minHeight: `${height}px`,
      maxHeight: `${height}px`,
      boxSizing: "border-box",
      zIndex: "9999",
      flex: "none",
    });

    map.invalidateSize({
      animate: false,
      pan: false,
    });
  };

  const syncViewAndBearing = (
    centerLatLng,
    zoomLevel,
    bearing = activeBearing,
  ) => {
    const normalizedBearing = normalizeBearing(bearing);
    map.setView(centerLatLng, zoomLevel, { animate: false });
    if (typeof map.setBearing === "function") {
      map.setBearing(normalizedBearing);
    }
    registry.bearing = normalizedBearing;
  };

  try {
    const sections = [];

    if (useSplitTopBottom) {
      const halfH = A4_HEIGHT / 2;
      const OUTER_MARGIN_Y = 72;
      const SIDE_MARGIN_X = 90;

      const metrics12 = getRotatedScreenMetrics(
        map,
        allPoints,
        12,
        activeBearing,
      );

      const usableHalfH = Math.max(100, halfH - OUTER_MARGIN_Y);
      const usableW = Math.max(100, A4_WIDTH - SIDE_MARGIN_X * 2);
      const halfSpanY12 = Math.max(1, metrics12.spanY / 2);

      const scale = Math.min(
        usableW / metrics12.spanX,
        usableHalfH / halfSpanY12,
      );
      const sharedZoom = getSafeFittedZoom(
        map,
        12 + Math.log2(Math.max(scale, 0.000001)),
        17.5,
      );

      const bearingRad = (activeBearing * Math.PI) / 180;
      const origin = map.project(allPoints[0], sharedZoom);

      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;

      allPoints.forEach((pt) => {
        const proj = map.project(pt, sharedZoom);
        const scr = rotateVector(
          proj.x - origin.x,
          proj.y - origin.y,
          bearingRad,
        );
        if (scr.x < minX) minX = scr.x;
        if (scr.x > maxX) maxX = scr.x;
        if (scr.y < minY) minY = scr.y;
        if (scr.y > maxY) maxY = scr.y;
      });

      const sharedCenterX = (minX + maxX) / 2;
      const midCenterY = (minY + maxY) / 2;
      const topCenterY = midCenterY - halfH / 2;
      const bottomCenterY = midCenterY + halfH / 2;

      const screenToLatLng = (scrX, scrY) => {
        const world = rotateVector(scrX, scrY, -bearingRad);
        return map.unproject(
          L.point(origin.x + world.x, origin.y + world.y),
          sharedZoom,
        );
      };

      sections.push(
        {
          label: "Bagian Atas",
          center: screenToLatLng(sharedCenterX, topCenterY),
          zoom: sharedZoom,
          width: A4_WIDTH,
          height: halfH,
          destY: 0,
          isLast: false,
        },
        {
          label: "Bagian Bawah",
          center: screenToLatLng(sharedCenterX, bottomCenterY),
          zoom: sharedZoom,
          width: A4_WIDTH,
          height: halfH,
          destY: halfH,
          isLast: true,
        },
      );
    } else {
      // Rute <= 10 km: 1x capture utuh
      const fullView = allPoints.length
        ? calculateExportView(
            map,
            allPoints,
            A4_WIDTH,
            A4_HEIGHT,
            activeBearing,
            75,
            17,
          )
        : { center: originalCenter, zoom: originalZoom };

      sections.push({
        label: "Utuh",
        center: fullView.center,
        zoom: fullView.zoom,
        width: A4_WIDTH,
        height: A4_HEIGHT,
        destY: 0,
        isLast: true,
      });
    }

    const canvas = document.createElement("canvas");
    canvas.width = Math.round(A4_WIDTH * PIXEL_RATIO);
    canvas.height = Math.round(A4_HEIGHT * PIXEL_RATIO);
    const context = canvas.getContext("2d");

    if (!context) {
      throw new Error("Browser gagal membuat canvas ekspor.");
    }

    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);

    const routeLineWidth = useSplitTopBottom ? 6.5 : 5;

    for (let i = 0; i < sections.length; i += 1) {
      const sec = sections[i];
      onStatus(
        sections.length > 1
          ? `Merender ${sec.label} (${i + 1}/2, rotasi ${Math.round(activeBearing)}°)...`
          : `Merender peta A4 (rotasi ${Math.round(activeBearing)}°)...`,
      );

      applyBoxSize(sec.width, sec.height);
      syncViewAndBearing(sec.center, sec.zoom, activeBearing);
      await waitForAnimationFrames(2);
      await waitForMapTiles(tileLayer, container);
      await new Promise((resolve) => setTimeout(resolve, 250));

      // Layer 1: Peta dasar (tile)
      if (overlayPane) overlayPane.style.display = "none";
      if (markerPane) markerPane.style.display = "none";
      if (tilePane) tilePane.style.display = originalTilePaneDisplay;
      if (attributionControl) {
        attributionControl.style.display = sec.isLast
          ? originalAttrDisplay
          : "none";
      }
      await waitForAnimationFrames(2);

      const baseDataUrl = await toPng(container, {
        width: sec.width,
        height: sec.height,
        pixelRatio: PIXEL_RATIO,
        cacheBust: true,
        backgroundColor: "#ffffff",
        filter: (node) =>
          !node?.classList?.contains("gr-label-rotate-controls"),
      });

      // Layer 2: Marker & Label
      if (overlayPane) overlayPane.style.display = "none";
      if (markerPane) markerPane.style.display = originalMarkerPaneDisplay;
      if (tilePane) tilePane.style.display = "none";
      if (attributionControl) attributionControl.style.display = "none";
      container.style.backgroundColor = "transparent";
      await waitForAnimationFrames(2);

      const foregroundDataUrl = await toPng(container, {
        width: sec.width,
        height: sec.height,
        pixelRatio: PIXEL_RATIO,
        cacheBust: true,
        backgroundColor: "transparent",
        filter: (node) =>
          !node?.classList?.contains("gr-label-rotate-controls"),
      });

      const [baseImage, foregroundImage] = await Promise.all([
        loadImageFromDataUrl(baseDataUrl),
        loadImageFromDataUrl(foregroundDataUrl),
      ]);

      const destY = Math.round(sec.destY * PIXEL_RATIO);
      const destW = Math.round(sec.width * PIXEL_RATIO);
      const destH = Math.round(sec.height * PIXEL_RATIO);

      context.drawImage(baseImage, 0, destY, destW, destH);

      // Gambar garis rute & leader line sesuai tampilan web
      context.save();
      context.beginPath();
      context.rect(0, destY, destW, destH);
      context.clip();
      context.setTransform(PIXEL_RATIO, 0, 0, PIXEL_RATIO, 0, destY);

      // 1. Garis Rute (Edges)
      (route?.edges || []).forEach((edge, index) => {
        const from = route?.vertices?.[index];
        const to = route?.vertices?.[index + 1];
        const latlngs =
          Array.isArray(edge.geometry) && edge.geometry.length > 1
            ? edge.geometry
            : from && to
              ? [
                  [from.lat, from.lng],
                  [to.lat, to.lng],
                ]
              : [];
        const points = latlngs.map((pt) => map.latLngToContainerPoint(pt));
        if (points.length < 2) return;

        const edgeColor = resolveEdgeColor(
          route.color,
          index,
          multiColorEdges,
        );

        if (multiColorEdges) {
          context.beginPath();
          context.moveTo(points[0].x, points[0].y);
          points.slice(1).forEach((point) => context.lineTo(point.x, point.y));
          context.strokeStyle = edgeColor;
          context.globalAlpha = 0.22;
          context.lineWidth = routeLineWidth * 2;
          context.lineCap = "round";
          context.lineJoin = "round";
          context.setLineDash([]);
          context.stroke();
        }

        context.beginPath();
        context.moveTo(points[0].x, points[0].y);
        points.slice(1).forEach((point) => context.lineTo(point.x, point.y));
        context.strokeStyle = edgeColor;
        context.globalAlpha = 0.95;
        context.lineWidth = routeLineWidth;
        context.lineCap = "round";
        context.lineJoin = "round";
        context.setLineDash(edge.fallback ? [6, 6] : []);
        context.stroke();
      });

      // 2. Garis Penghubung Label (Leader Lines) - Hitam Putus-putus sesuai tampilan web
      const leaderLines = registry.leaderLineLayers[route.id];
      if (leaderLines) {
        leaderLines.eachLayer((leaderLine) => {
          const points = leaderLine
            .getLatLngs()
            .map((point) => map.latLngToContainerPoint(point));
          if (points.length < 2) return;

          context.beginPath();
          context.moveTo(points[0].x, points[0].y);
          points.slice(1).forEach((point) => context.lineTo(point.x, point.y));
          context.lineCap = "round";
          context.lineJoin = "round";
          context.setLineDash([4, 4]);
          context.strokeStyle = "#0f172a";
          context.globalAlpha = 0.85;
          context.lineWidth = 2;
          context.stroke();
        });
      }

      context.globalAlpha = 1;
      context.setLineDash([]);
      context.restore();

      // 3. Tempel Marker & Label
      context.drawImage(foregroundImage, 0, destY, destW, destH);
    }

    return canvas.toDataURL("image/png");
  } finally {
    antiFadeStyle.remove();

    if (zoomControl) {
      zoomControl.style.display = originalZoomDisplay;
    }
    if (attributionControl) {
      attributionControl.style.display = originalAttrDisplay;
    }
    if (tilePane) tilePane.style.display = originalTilePaneDisplay;
    if (overlayPane) overlayPane.style.display = originalOverlayPaneDisplay;
    if (markerPane) markerPane.style.display = originalMarkerPaneDisplay;

    if (originalStyle === null) {
      container.removeAttribute("style");
    } else {
      container.setAttribute("style", originalStyle);
    }

    map.invalidateSize({
      animate: false,
      pan: false,
    });

    syncViewAndBearing(originalCenter, originalZoom, originalBearing);
    await waitForAnimationFrames(2);
    completeLabelLayout(false);
  }
}

export function nextRequestVersion(routeId) {
  registry.requestVersion[routeId] =
    (registry.requestVersion[routeId] || 0) + 1;
  return registry.requestVersion[routeId];
}

export function isCurrentRequest(routeId, version) {
  return registry.requestVersion[routeId] === version;
}

let bearingLayoutTimer = null;

export function setMapBearing(degrees) {
  const normalized = normalizeBearing(degrees);

  registry.bearing = normalized;

  if (!registry.map) return;

  if (typeof registry.map.setBearing === "function") {
    registry.map.setBearing(normalized);

    // Ambil nilai aktual dari plugin.
    registry.bearing = getMapBearing();

    clearTimeout(bearingLayoutTimer);

    bearingLayoutTimer = setTimeout(() => {
      completeLabelLayout(false);
    }, 120);
  }
}

export function getMapBearing() {
  const map = registry.map;

  // Prioritaskan bearing aktual dari leaflet-rotate.
  if (map && typeof map.getBearing === "function") {
    const actualBearing = Number(map.getBearing());

    if (Number.isFinite(actualBearing)) {
      return normalizeBearing(actualBearing);
    }
  }

  return normalizeBearing(registry.bearing);
}

export function resetMapBearing() {
  registry.bearing = 0;

  if (!registry.map) return;

  if (typeof registry.map.resetNorth === "function") {
    registry.map.resetNorth({
      animate: true,
    });
  } else {
    setMapBearing(0);
  }
}
