// ---------------------------------------------------------------------------
// graphApp.js — the Alpine.js component factory for GraphRoute Studio.
//
// IMPORTANT reactivity boundary (see mapRegistry.js for the full rationale):
// `this` here (the Alpine component instance) holds ONLY plain,
// JSON-serializable state. Every single time we need to hand data to
// Leaflet, we first pull it out via Alpine.raw(...) / JSON copies, so
// Leaflet never receives — and never mutates — a reactive Proxy.
// ---------------------------------------------------------------------------

import {
  initMap,
  setMapStyle,
  flyTo,
  invalidateSize,
  renderRoute,
  showRoute,
  hideRoute,
  destroyRouteLayers,
  fitToRoute,
  fitToAllRoutes,
  nextRequestVersion,
  isCurrentRequest,
} from './mapRegistry.js';
import { fetchOsrmRouteEdges, detectTurnVertices, haversineDistanceKm } from './geo.js';
import {
  pathSequence,
  weightSumFormula,
  totalWeightKm,
  fullReportMarkdown,
  fullReportLatex,
} from './notation.js';

const STORAGE_KEY = 'graphroute-studio:v1';
const MEDAN_CENTER = [3.69, 98.66];
const DEFAULT_ZOOM = 13;

const ROUTE_PALETTE = ['#22d3ee', '#34d399', '#3b82f6', '#f59e0b', '#f472b6', '#a78bfa', '#fb7185', '#2dd4bf'];

function parseCoordinatePair(value) {
  const match = value.trim().match(/^\(?\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*,\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*\)?$/);
  if (!match) return null;

  const lat = Number(match[1]);
  const lng = Number(match[2]);
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng };
}

function uid(prefix) {
  const rand =
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `${prefix}-${rand}`;
}

function blankRoute(index) {
  return {
    id: uid('route'),
    shortName: `P${index}`,
    name: `Rute ${index}`,
    color: ROUTE_PALETTE[(index - 1) % ROUTE_PALETTE.length],
    vertices: [],
    edges: [],
    loading: false,
  };
}

function defaultRoutes() {
  return [1, 2, 3, 4, 5].map((n) => blankRoute(n));
}

function clearCurrentOriginCookies() {
  const cookieNames = document.cookie
    .split(';')
    .map((cookie) => cookie.split('=')[0].trim())
    .filter(Boolean);
  const paths = new Set(['/']);
  const segments = window.location.pathname.split('/').filter(Boolean);
  let path = '';

  segments.forEach((segment) => {
    path += `/${segment}`;
    paths.add(path);
    paths.add(`${path}/`);
  });

  cookieNames.forEach((name) => {
    paths.forEach((cookiePath) => {
      document.cookie = `${name}=; Max-Age=0; path=${cookiePath}; SameSite=Lax`;
      document.cookie = `${name}=; Max-Age=0; path=${cookiePath}; domain=${window.location.hostname}; SameSite=Lax`;
    });
  });
}

export function graphApp() {
  let locationSearchController = null;
  let locationSearchTimer = null;

  return {
    // ---------------------------------------------------------------- state
    routes: defaultRoutes(),
    activeRouteId: null,
    filterMode: 'single', // 'single' | 'all'
    mapStyle: 'dark', // 'dark' | 'light'
    vertexSize: 32,
    showVertexNames: true,
    showEdgeRoadNames: true,
    turnMinSegmentKm: 0.3,
    detectingTurnsRouteId: null,
    cleanMode: false,
    mobileViewport: false,
    sidebarOpen: true,
    toast: null,
    editingVertexKey: null, // `${routeId}::${vertexId}` currently being edited in sidebar
    renamingRouteId: null,
    notationView: 'markdown', // 'markdown' | 'latex'
    importError: null,
    locationQuery: '',
    locationSuggestions: [],
    locationLoading: false,
    locationError: '',
    locationSuggestionsOpen: false,
    highlightedLocationIndex: 0,
    locationRequestId: 0,
    draggedVertexId: null,
    vertexDropTargetId: null,
    draggedRouteId: null,
    routeDropTargetId: null,

    // ------------------------------------------------------------ computed
    get activeRoute() {
      return this.routes.find((r) => r.id === this.activeRouteId) || null;
    },

    get visibleRoutes() {
      if (this.filterMode === 'all') return this.routes.filter((r) => r.vertices.length > 0);
      const active = this.activeRoute;
      return active ? [active] : [];
    },

    get fullNotationText() {
      const plainRoutes = this.routes.map((r) => structuredCloneRoute(r));
      return this.notationView === 'latex' ? fullReportLatex(plainRoutes) : fullReportMarkdown(plainRoutes);
    },

    // ------------------------------------------------------------------ init
    init() {
      const syncViewport = () => {
        const mobile = window.matchMedia('(max-width: 767px)').matches;
        if (mobile !== this.mobileViewport) {
          this.mobileViewport = mobile;
          this.sidebarOpen = !mobile;
        }
      };

      syncViewport();
      this.loadFromStorage();
      if (!this.activeRouteId && this.routes.length) {
        this.activeRouteId = this.routes[0].id;
      }

      initMap(
        'gr-map',
        MEDAN_CENTER,
        DEFAULT_ZOOM,
        this.mapStyle,
        (lat, lng) => this.handleMapClick(lat, lng)
      );

      this.renderActiveLayers();

      // Keep Leaflet's internal size in sync whenever the sidebar or clean
      // mode changes the map container's dimensions.
      this.$watch('cleanMode', () => this.$nextTick(() => invalidateSize()));
      this.$watch('sidebarOpen', () => this.$nextTick(() => invalidateSize()));

      window.addEventListener('resize', () => {
        syncViewport();
        invalidateSize();
      });
    },

    // --------------------------------------------------------- persistence
    loadFromStorage() {
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed.routes) && parsed.routes.length) {
          this.routes = parsed.routes.map((r, i) => ({
            ...blankRoute(i + 1),
            ...r,
            edges: Array.isArray(r.edges) ? r.edges : [],
            vertices: Array.isArray(r.vertices) ? r.vertices : [],
          }));
          this.activeRouteId = parsed.activeRouteId || this.routes[0].id;
          this.filterMode = parsed.filterMode || 'single';
          this.mapStyle = parsed.mapStyle || 'dark';
          this.vertexSize = Math.min(32, Math.max(12, Number(parsed.vertexSize) || 32));
          this.showVertexNames = parsed.showVertexNames !== false;
          this.showEdgeRoadNames = parsed.showEdgeRoadNames !== false;
          this.turnMinSegmentKm = Math.min(2, Math.max(0.05, Number(parsed.turnMinSegmentKm) || 0.3));
        }
      } catch (err) {
        console.warn('GraphRoute Studio: gagal memuat data tersimpan.', err);
      }
    },

    persist() {
      try {
        const payload = {
          routes: this.routes.map((r) => structuredCloneRoute(r)),
          activeRouteId: this.activeRouteId,
          filterMode: this.filterMode,
          mapStyle: this.mapStyle,
          vertexSize: this.vertexSize,
          showVertexNames: this.showVertexNames,
          showEdgeRoadNames: this.showEdgeRoadNames,
          turnMinSegmentKm: this.turnMinSegmentKm,
        };
        localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
      } catch (err) {
        console.warn('GraphRoute Studio: gagal menyimpan data.', err);
      }
    },

    // ------------------------------------------------------------- toast UI
    showToast(message) {
      this.toast = message;
      clearTimeout(this._toastTimer);
      this._toastTimer = setTimeout(() => {
        this.toast = null;
      }, 2400);
    },

    showGuide() {
      window.alert([
        '📖 PANDUAN SINGKAT GRAPHROUTE STUDIO',
        '',
        '1. KELOLA RUTE (P1 - Pn)',
        '   • Klik [+ Rute] untuk menambah alternatif jalur.',
        '   • Klik ikon salin untuk menduplikasi rute.',
        '   • Seret ikon titik enam (⋮⋮) untuk mengurutkan ulang rute.',
        '',
        '2. TAMBAH & ATUR SIMPUL (V)',
        '   • Klik di peta, cari nama jalan, atau tempel koordinat (lat, lng).',
        '   • Geser pin di peta untuk menyesuaikan lokasi; jarak rute akan diperbarui.',
        '   • Gunakan [sisip] atau seret simpul di sidebar untuk mengubah urutannya.',
        '   • Cukup taruh titik awal & tujuan, lalu klik [Deteksi belokan] —',
        '     simpul otomatis ditaruh di setiap belokan dan tiap sisi diberi nama jalan.',
        '',
        '3. SCREENSHOT LAPORAN BERSIH',
        '   • Pilih [Fokus 1 Rute], [Light (Cetak)], lalu [Clean Mode].',
        '',
        '4. SALIN NOTASI & BACKUP',
        '   • Salin tabel Markdown/LaTeX atau Export JSON untuk menyimpan data.',
      ].join('\n'));
    },

    onLocationInput(value) {
      this.locationQuery = value;
      this.locationSuggestions = [];
      this.locationError = '';
      this.highlightedLocationIndex = 0;
      this.locationRequestId += 1;
      this.locationLoading = false;
      this.locationSuggestionsOpen = value.trim().length >= 3;

      clearTimeout(locationSearchTimer);
      if (locationSearchController) {
        locationSearchController.abort();
        locationSearchController = null;
      }

      const coordinates = parseCoordinatePair(value);
      if (coordinates) {
        const label = `${coordinates.lat.toFixed(5)}, ${coordinates.lng.toFixed(5)}`;
        this.locationSuggestions = [{
          id: 'coordinates',
          name: `Koordinat ${label}`,
          label: 'Gunakan Koordinat Ini',
          detail: label,
          ...coordinates,
        }];
        return;
      }

      if (this.locationSuggestionsOpen) {
        locationSearchTimer = setTimeout(() => this.searchLocations(), 400);
      }
    },

    async searchLocations() {
      const query = this.locationQuery.trim();
      if (query.length < 3) return;

      const requestId = this.locationRequestId;
      const controller = new AbortController();
      locationSearchController = controller;
      this.locationLoading = true;
      this.locationError = '';

      try {
        const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&limit=6`;
        const response = await fetch(url, { signal: controller.signal, cache: 'no-store' });
        if (!response.ok) throw new Error(`Photon HTTP ${response.status}`);
        const data = await response.json();
        if (requestId !== this.locationRequestId) return;

        this.locationSuggestions = (data.features || []).map((feature) => {
          const [lng, lat] = feature.geometry.coordinates;
          const properties = feature.properties || {};
          const name = properties.name || properties.street || properties.city || query;
          const city = properties.city || properties.district;
          const label = [properties.name, city, properties.state, properties.country]
            .filter((part, index, parts) => part && parts.indexOf(part) === index)
            .join(', ');
          const detail = [properties.street, city, properties.state]
            .filter((part, index, parts) => part && parts.indexOf(part) === index && part !== name)
            .join(' · ');

          return {
            id: `${properties.osm_type || 'place'}-${properties.osm_id || `${lat}-${lng}`}`,
            name,
            label: label || name,
            detail,
            lat,
            lng,
          };
        });
      } catch (error) {
        if (error.name !== 'AbortError' && requestId === this.locationRequestId) {
          this.locationError = 'Pencarian gagal. Periksa koneksi lalu coba lagi.';
        }
      } finally {
        if (requestId === this.locationRequestId) this.locationLoading = false;
        if (locationSearchController === controller) locationSearchController = null;
      }
    },

    moveLocationHighlight(direction) {
      if (!this.locationSuggestions.length) return;
      const count = this.locationSuggestions.length;
      this.highlightedLocationIndex = (this.highlightedLocationIndex + direction + count) % count;
    },

    chooseHighlightedLocation() {
      const location = this.locationSuggestions[this.highlightedLocationIndex];
      if (location) this.selectLocation(location);
    },

    selectLocation(location) {
      const route = this.activeRoute;
      if (!route) return;

      this.addVertex(route.id, location.lat, location.lng, null, location.name);
      this.locationQuery = '';
      this.locationSuggestions = [];
      this.locationSuggestionsOpen = false;
      this.locationError = '';
      flyTo([location.lat, location.lng], 15);
      this.showToast(`${location.name} ditambahkan ke ${route.shortName}`);
    },

    // ------------------------------------------------------------- render
    renderActiveLayers() {
      // Detach everything first, then attach exactly what the current
      // filter mode calls for. Re-rendering a route's own layers happens
      // separately in recomputeAndRender(routeId).
      this.routes.forEach((r) => hideRoute(r.id));
      this.visibleRoutes.forEach((r) => {
        renderRoute(
          structuredCloneRoute(r),
          r.id === this.activeRouteId,
          (routeId, vertexId, lat, lng) => this.onVertexDragEnd(routeId, vertexId, lat, lng),
          (routeId, vertexId) => this.onVertexMarkerClick(routeId, vertexId),
          this.vertexSize,
          this.showVertexNames,
          this.showEdgeRoadNames
        );
        showRoute(r.id);
      });
    },

    setFilterMode(mode) {
      this.filterMode = mode;
      this.renderActiveLayers();
      this.persist();
    },

    setMapStyleMode(style) {
      this.mapStyle = style;
      setMapStyle(style);
      this.persist();
    },

    toggleCleanMode() {
      this.cleanMode = !this.cleanMode;
    },

    setVertexSize(size) {
      this.vertexSize = Math.min(32, Math.max(12, Number(size) || 32));
      this.renderActiveLayers();
      this.persist();
    },

    setEdgeRoadNamesVisible(visible) {
      this.showEdgeRoadNames = visible;
      this.renderActiveLayers();
      this.persist();
    },

    setTurnMinSegment(km) {
      this.turnMinSegmentKm = Math.min(2, Math.max(0.05, Number(km) || 0.3));
      this.persist();
    },

    // ------------------------------------------------ auto turn detection
    /**
     * Replace the route's auto-generated vertices with a fresh set placed at
     * every turn of the OSRM route through the user's own points (start,
     * destination and any via-points). Re-running is idempotent: vertices
     * created by a previous run (`auto: true`) are dropped first, while any
     * vertex the user placed, dragged or renamed is kept as an anchor.
     */
    async autoDetectTurns(routeId) {
      const route = this.routes.find((r) => r.id === routeId);
      if (!route) return;
      const anchors = route.vertices
        .filter((v) => !v.auto)
        .map((v) => ({ id: v.id, lat: v.lat, lng: v.lng, name: v.name || '' }));
      if (anchors.length < 2) {
        this.showToast('Tentukan dulu minimal titik awal & tujuan');
        return;
      }

      this.detectingTurnsRouteId = routeId;
      const version = nextRequestVersion(routeId);
      try {
        const result = await detectTurnVertices(anchors, { minSegmentKm: this.turnMinSegmentKm });
        if (!isCurrentRequest(routeId, version)) return;
        route.vertices = result.vertices.map((v) => ({
          id: v.id || uid('v'),
          lat: v.lat,
          lng: v.lng,
          name: v.name || '',
          auto: !!v.auto,
        }));
        route.edges = result.edges;
        route.loading = false;
        this.renderActiveLayers();
        this.persist();
        const turns = result.vertices.filter((v) => v.auto).length;
        this.showToast(`${turns} titik belokan ditambahkan ke ${route.shortName}`);
      } catch (err) {
        this.showToast('Gagal mendeteksi belokan — OSRM tidak bisa dihubungi');
      } finally {
        if (this.detectingTurnsRouteId === routeId) this.detectingTurnsRouteId = null;
      }
    },

    clearAutoTurns(routeId) {
      const route = this.routes.find((r) => r.id === routeId);
      if (!route) return;
      const before = route.vertices.length;
      route.vertices = route.vertices.filter((v) => !v.auto);
      if (route.vertices.length === before) return;
      this.recomputeAndRender(routeId);
      this.showToast('Titik belokan otomatis dihapus');
    },

    autoTurnCount(route) {
      return route ? route.vertices.filter((v) => v.auto).length : 0;
    },

    setVertexNamesVisible(visible) {
      this.showVertexNames = visible;
      this.renderActiveLayers();
      this.persist();
    },

    // --------------------------------------------------------- route CRUD
    addRoute() {
      const nextIndex = this.routes.length + 1;
      const route = blankRoute(nextIndex);
      this.routes.push(route);
      this.activeRouteId = route.id;
      this.persist();
      this.showToast(`${route.shortName} ditambahkan`);
    },

    resetApp() {
      const confirmed = window.confirm(
        'Reset GraphRoute Studio? Semua rute dan data tersimpan di browser ini akan dihapus.'
      );
      if (!confirmed) return;

      clearTimeout(locationSearchTimer);
      if (locationSearchController) {
        locationSearchController.abort();
        locationSearchController = null;
      }

      this.routes.forEach((route) => destroyRouteLayers(route.id));
      this.routes = defaultRoutes();
      this.activeRouteId = this.routes[0].id;
      this.filterMode = 'single';
      this.mapStyle = 'dark';
      this.cleanMode = false;
      this.notationView = 'markdown';
      this.locationQuery = '';
      this.locationSuggestions = [];
      this.locationLoading = false;
      this.locationError = '';
      this.locationSuggestionsOpen = false;
      this.highlightedLocationIndex = 0;
      this.locationRequestId += 1;
      this.importError = null;

      localStorage.clear();
      clearCurrentOriginCookies();
      setMapStyle('dark');
      flyTo(MEDAN_CENTER, DEFAULT_ZOOM);
      this.renderActiveLayers();
      invalidateSize();
      this.showToast('Semua rute dan data lokal telah direset');
    },

    duplicateRoute(routeId) {
      const source = this.routes.find((route) => route.id === routeId);
      if (!source) return;

      const nextIndex = this.routes.length + 1;
      const duplicate = {
        ...blankRoute(nextIndex),
        name: `${source.name} (salinan)`,
        vertices: source.vertices.map((vertex) => ({ ...vertex, id: uid('v') })),
        edges: [],
      };

      this.routes.push(duplicate);
      this.activeRouteId = duplicate.id;
      this.renderActiveLayers();
      this.recomputeAndRender(duplicate.id);
      this.showToast(`${duplicate.shortName} dibuat dari ${source.shortName}`);
    },

    removeRoute(routeId) {
      if (this.routes.length <= 1) {
        this.showToast('Minimal harus ada 1 rute.');
        return;
      }
      const index = this.routes.findIndex((r) => r.id === routeId);
      if (index === -1) return;
      destroyRouteLayers(routeId);
      this.routes.splice(index, 1);
      if (this.activeRouteId === routeId) {
        this.activeRouteId = this.routes[Math.max(0, index - 1)].id;
      }
      this.renderActiveLayers();
      this.persist();
    },

    setActiveRoute(routeId) {
      this.activeRouteId = routeId;
      this.renderActiveLayers();
      this.persist();
    },

    startRenameRoute(routeId) {
      this.renamingRouteId = routeId;
    },

    commitRenameRoute(routeId, newName) {
      const route = this.routes.find((r) => r.id === routeId);
      if (route) route.name = (newName || '').trim() || route.name;
      this.renamingRouteId = null;
      this.persist();
    },

    focusRouteOnMap(routeId) {
      const route = this.routes.find((r) => r.id === routeId);
      if (route && route.vertices.length) fitToRoute(structuredCloneRoute(route));
    },

    focusAllRoutes() {
      fitToAllRoutes(this.routes.map((r) => structuredCloneRoute(r)));
    },

    // -------------------------------------------------------- vertex CRUD
    handleMapClick(lat, lng) {
      if (!this.activeRoute) return;
      this.addVertex(this.activeRoute.id, lat, lng);
    },

    addVertex(routeId, lat, lng, insertIndex = null, name = '') {
      const route = this.routes.find((r) => r.id === routeId);
      if (!route) return;
      const vertex = { id: uid('v'), lat, lng, name };
      if (insertIndex === null || insertIndex >= route.vertices.length) {
        route.vertices.push(vertex);
      } else {
        route.vertices.splice(insertIndex, 0, vertex);
      }
      this.recomputeAndRender(routeId);
    },

    insertVertexAfter(routeId, afterVertexId, lat, lng) {
      const route = this.routes.find((r) => r.id === routeId);
      if (!route) return;
      const idx = route.vertices.findIndex((v) => v.id === afterVertexId);
      this.addVertex(routeId, lat, lng, idx === -1 ? null : idx + 1);
    },

    startVertexDrag(vertexId, event) {
      this.draggedVertexId = vertexId;
      this.vertexDropTargetId = null;
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', vertexId);
      }
    },

    setVertexDropTarget(vertexId) {
      if (this.draggedVertexId && this.draggedVertexId !== vertexId) {
        this.vertexDropTargetId = vertexId;
      }
    },

    finishVertexDrag() {
      this.draggedVertexId = null;
      this.vertexDropTargetId = null;
    },

    reorderVertex(routeId, sourceVertexId, targetVertexId) {
      const route = this.routes.find((r) => r.id === routeId);
      if (!route || !sourceVertexId || sourceVertexId === targetVertexId) {
        this.finishVertexDrag();
        return;
      }

      const sourceIndex = route.vertices.findIndex((vertex) => vertex.id === sourceVertexId);
      const targetIndex = route.vertices.findIndex((vertex) => vertex.id === targetVertexId);
      if (sourceIndex === -1 || targetIndex === -1) {
        this.finishVertexDrag();
        return;
      }

      const [vertex] = route.vertices.splice(sourceIndex, 1);
      const destinationIndex = sourceIndex < targetIndex ? targetIndex - 1 : targetIndex;
      route.vertices.splice(destinationIndex, 0, vertex);
      this.finishVertexDrag();
      this.recomputeAndRender(routeId);
    },

    startRouteDrag(routeId, event) {
      this.draggedRouteId = routeId;
      if (event?.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', routeId);
      }
    },

    setRouteDropTarget(routeId) {
      if (this.draggedRouteId && this.draggedRouteId !== routeId) {
        this.routeDropTargetId = routeId;
      }
    },

    finishRouteDrag() {
      this.draggedRouteId = null;
      this.routeDropTargetId = null;
    },

    reorderRoute(fromId, toId) {
      this.finishRouteDrag();
      if (!fromId || !toId || fromId === toId) return;

      const fromIndex = this.routes.findIndex((r) => r.id === fromId);
      const toIndex = this.routes.findIndex((r) => r.id === toId);
      if (fromIndex === -1 || toIndex === -1) return;

      // Pindahkan posisi rute di dalam array
      const [movedRoute] = this.routes.splice(fromIndex, 1);
      this.routes.splice(toIndex, 0, movedRoute);

      // Perbarui penomoran otomatis P1, P2, P3... sesuai urutan baru
      this.routes.forEach((route, idx) => {
        route.shortName = `P${idx + 1}`;
      });

      this.renderActiveLayers();
      this.persist();
    },

    removeVertex(routeId, vertexId) {
      const route = this.routes.find((r) => r.id === routeId);
      if (!route) return;
      const idx = route.vertices.findIndex((v) => v.id === vertexId);
      if (idx === -1) return;
      route.vertices.splice(idx, 1);
      this.recomputeAndRender(routeId);
    },

    updateVertexName(routeId, vertexId, name) {
      const route = this.routes.find((r) => r.id === routeId);
      const vertex = route && route.vertices.find((v) => v.id === vertexId);
      if (vertex) {
        vertex.name = name;
        vertex.auto = false;
        this.renderActiveLayers();
      }
      this.persist();
    },

    onVertexDragEnd(routeId, vertexId, lat, lng) {
      const route = this.routes.find((r) => r.id === routeId);
      const vertex = route && route.vertices.find((v) => v.id === vertexId);
      if (!vertex) return;
      vertex.lat = lat;
      vertex.lng = lng;
      vertex.auto = false; // a dragged turn point becomes a fixed anchor
      this.recomputeAndRender(routeId);
    },

    onVertexMarkerClick(routeId, vertexId) {
      this.setActiveRoute(routeId);
      this.editingVertexKey = `${routeId}::${vertexId}`;
      // scroll sidebar row into view
      this.$nextTick(() => {
        const el = document.getElementById(`vertex-row-${vertexId}`);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    },

    // ------------------------------------------------- OSRM recomputation
    async recomputeAndRender(routeId) {
      this.persist();
      this.renderActiveLayers(); // immediate redraw with straight-line fallback geometry
      await this.recomputeEdges(routeId);
    },

    async recomputeImportedRoutes() {
      await Promise.all(this.routes.map((route) => this.recomputeAndRender(route.id)));
    },

    async recomputeEdges(routeId) {
      const route = this.routes.find((r) => r.id === routeId);
      if (!route) return;
      if (route.vertices.length < 2) {
        route.edges = [];
        this.renderActiveLayers();
        this.persist();
        return;
      }

      const version = nextRequestVersion(routeId);
      route.loading = true;

      const vertices = route.vertices.map((v) => ({ lat: v.lat, lng: v.lng }));
      const previousNames = route.edges.map((e) => e.roadName || '');

      // Seed immediately with Haversine so the UI never shows stale numbers.
      route.edges = vertices.slice(0, -1).map((a, i) => {
        const b = vertices[i + 1];
        return {
          distanceKm: haversineDistanceKm(a.lat, a.lng, b.lat, b.lng),
          geometry: [[a.lat, a.lng], [b.lat, b.lng]],
          fallback: true,
          roadName: previousNames[i] || '',
          roads: [],
        };
      });

      // One OSRM request for the whole route; each leg also carries the
      // street name(s) travelled, used to label the edge.
      const results = await fetchOsrmRouteEdges(vertices);

      if (!isCurrentRequest(routeId, version)) return; // a newer edit superseded this fetch

      route.edges = results;
      route.loading = false;
      this.renderActiveLayers();
      this.persist();
    },

    // ---------------------------------------------------------------- preset
    loadMedanPreset() {
      const route = this.activeRoute || this.routes[0];
      route.vertices = [
        { id: uid('v'), lat: 3.7155, lng: 98.6565, name: 'Rumah (Jl. Marelan II)' },
        { id: uid('v'), lat: 3.5651, lng: 98.6557, name: 'POLMED (Jl. Almamater No. 1)' },
      ];
      route.name = route.name === `Rute ${route.shortName.slice(1)}` ? 'Marelan ke POLMED' : route.name;
      this.activeRouteId = route.id;
      flyTo(MEDAN_CENTER, 12);
      this.recomputeAndRender(route.id);
      this.showToast('Contoh rute Medan dimuat');
    },

    // -------------------------------------------------------------- export
    exportJson() {
      const payload = {
        exportedAt: new Date().toISOString(),
        app: 'GraphRoute Studio',
        version: 1,
        routes: this.routes.map((r) => structuredCloneRoute(r)),
        activeRouteId: this.activeRouteId,
        filterMode: this.filterMode,
        mapStyle: this.mapStyle,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `graphroute-studio-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      this.showToast('Konfigurasi graf diekspor (JSON)');
    },

    triggerImport() {
      this.$refs.importInput.click();
    },

    async handleImportFile(event) {
      const file = event.target.files && event.target.files[0];
      event.target.value = '';
      if (!file) return;
      this.importError = null;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        if (!Array.isArray(parsed.routes)) throw new Error('Format tidak valid: field "routes" tidak ditemukan.');

        this.routes.forEach((r) => destroyRouteLayers(r.id));
        this.routes = parsed.routes.map((r, i) => ({
          ...blankRoute(i + 1),
          ...r,
          id: r.id || uid('route'),
          vertices: Array.isArray(r.vertices) ? r.vertices.map((v) => ({ ...v, id: v.id || uid('v') })) : [],
          edges: Array.isArray(r.edges) ? r.edges : [],
          color: r.color || ROUTE_PALETTE[i % ROUTE_PALETTE.length],
        }));
        this.activeRouteId = parsed.activeRouteId && this.routes.some((r) => r.id === parsed.activeRouteId)
          ? parsed.activeRouteId
          : this.routes[0]?.id || null;
        this.filterMode = parsed.filterMode === 'all' ? 'all' : 'single';
        if (parsed.mapStyle === 'light' || parsed.mapStyle === 'dark') {
          this.mapStyle = parsed.mapStyle;
          setMapStyle(this.mapStyle);
        }

        await this.recomputeImportedRoutes();
        this.persist();
        this.showToast('Konfigurasi graf berhasil diimpor');
      } catch (err) {
        this.importError = err.message || 'Gagal membaca file JSON.';
        this.showToast('Impor gagal: periksa format file');
      }
    },

    // ------------------------------------------------------------- notation
    pathSequenceFor(route) {
      return pathSequence(structuredCloneRoute(route));
    },
    weightSumFor(route) {
      return weightSumFormula(structuredCloneRoute(route));
    },
    totalKmFor(route) {
      return totalWeightKm(structuredCloneRoute(route));
    },

    async copyFullReport() {
      try {
        await navigator.clipboard.writeText(this.fullNotationText);
        this.showToast(`Tabel ${this.notationView === 'latex' ? 'LaTeX' : 'Markdown'} disalin ke clipboard`);
      } catch (err) {
        this.showToast('Gagal menyalin — salin manual dari kotak teks');
      }
    },
  };
}

/** Deep, plain-object clone of a route — strips any Alpine Proxy wrapper. */
function structuredCloneRoute(route) {
  return {
    id: route.id,
    shortName: route.shortName,
    name: route.name,
    color: route.color,
    loading: !!route.loading,
    vertices: route.vertices.map((v) => ({ id: v.id, lat: v.lat, lng: v.lng, name: v.name || '', auto: !!v.auto })),
    edges: route.edges.map((e) => ({
      distanceKm: e.distanceKm,
      geometry: e.geometry ? e.geometry.map(([lat, lng]) => [lat, lng]) : [],
      fallback: !!e.fallback,
      roadName: e.roadName || '',
      roads: Array.isArray(e.roads) ? [...e.roads] : [],
    })),
  };
}
