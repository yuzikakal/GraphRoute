// ---------------------------------------------------------------------------
// graphApp.js — Alpine.js component factory for GraphRoute Studio.
// ---------------------------------------------------------------------------

import {
  initMap,
  setMapStyle,
  setMapBearing,
  getMapBearing,
  resetMapBearing,
  flyTo,
  invalidateSize,
  renderRoute,
  showRoute,
  hideRoute,
  destroyRouteLayers,
  fitToRoute,
  fitToAllRoutes,
  exportMapPng,
  beginLabelLayout,
  completeLabelLayout,
  nextRequestVersion,
  isCurrentRequest,
} from './mapRegistry.js';
import {
  fetchOsrmEdge,
  fetchOsrmRouteCandidates,
  haversineDistanceKm,
  strategicRouteGraph,
} from './geo.js';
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
  const match = value
    .trim()
    .match(/^\(?\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*,\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*\)?$/);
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
  const journeySearchControllers = {};
  const journeySearchTimers = {};

  return {
    // ---------------------------------------------------------------- state
    routes: defaultRoutes(),
    activeRouteId: null,
    filterMode: 'single',
    mapStyle: 'dark',
    mapBearing: 0,
    sidebarTab: 'journey',
    vertexSize: 32,
    showVertexNames: true,
    edgeLabelMode: 'both',
    vertexLabelSize: 8,
    edgeLabelSize: 8.5,
    mapExporting: false,
    cleanMode: false,
    mobileViewport: false,
    sidebarOpen: true,
    toast: null,
    editingVertexKey: null,
    renamingRouteId: null,
    notationView: 'markdown',
    importError: null,
    locationQuery: '',
    locationSuggestions: [],
    locationLoading: false,
    locationError: '',
    locationSuggestionsOpen: false,
    highlightedLocationIndex: 0,
    locationRequestId: 0,
    tripSetupOpen: true,
    journeyGuideVisible: true,
    tripOriginQuery: '',
    tripDestinationQuery: '',
    tripOrigin: null,
    tripDestination: null,
    journeySuggestions: { origin: [], destination: [] },
    journeyLoading: { origin: false, destination: false },
    journeyErrors: { origin: '', destination: '' },
    journeyRequestIds: { origin: 0, destination: 0 },
    mapPickTarget: null,
    generatingRoutes: false,
    coordinateDrafts: {},
    coordinateErrors: {},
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

    get journeyStepHint() {
      if (this.mapPickTarget === 'origin') {
        return '📍 Mode Pilih di Peta aktif: Klik lokasi mana saja di peta untuk menetapkan Titik Awal (Start).';
      }
      if (this.mapPickTarget === 'destination') {
        return '🏁 Mode Pilih di Peta aktif: Klik lokasi mana saja di peta untuk menetapkan Titik Akhir (Tujuan).';
      }
      if (!this.tripOrigin && !this.tripDestination) {
        return 'Langkah 1: Ketik nama tempat/koordinat pada kolom Titik Awal atau klik ikon pin untuk memilih langsung di peta.';
      }
      if (this.tripOrigin && !this.tripDestination) {
        return 'Langkah 2: Titik Awal terkunci. Sekarang tentukan Titik Akhir (Tujuan) untuk menghitung jalur.';
      }
      if (!this.tripOrigin && this.tripDestination) {
        return 'Langkah 2: Titik Akhir terkunci. Sekarang tentukan Titik Awal (Start) untuk memulai perhitungan.';
      }
      return 'Siap! Klik tombol "Buat 5 Alternatif Rute" untuk menghasilkan graf lintasan terpendek.';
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
        (lat, lng) => this.handleMapClick(lat, lng),
        (bearing) => {
          this.mapBearing = bearing;

          clearTimeout(this._bearingPersistTimer);

          this._bearingPersistTimer = setTimeout(() => {
            this.persist();
          }, 250);
        }
      );

      this.renderActiveLayers();

      this.$watch('cleanMode', () => this.$nextTick(() => invalidateSize()));
      this.$watch('sidebarOpen', () => this.$nextTick(() => invalidateSize()));
      this.$watch('mapPickTarget', (target) => {
        const mapEl = document.getElementById('gr-map');
        if (mapEl) {
          mapEl.style.cursor = target ? 'crosshair' : '';
        }
      });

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
            edges: Array.isArray(r.edges)
              ? r.edges.map((edge) => ({
                  ...edge,
                  labelLat: Number.isFinite(edge.labelLat) ? edge.labelLat : null,
                  labelLng: Number.isFinite(edge.labelLng) ? edge.labelLng : null,
                  labelAngle: Number.isFinite(edge.labelAngle) ? edge.labelAngle : null,
                }))
              : [],
            vertices: Array.isArray(r.vertices)
              ? r.vertices.map((vertex) => ({
                  ...vertex,
                  labelLat: Number.isFinite(vertex.labelLat) ? vertex.labelLat : null,
                  labelLng: Number.isFinite(vertex.labelLng) ? vertex.labelLng : null,
                  labelAngle: Number.isFinite(vertex.labelAngle) ? vertex.labelAngle : 0,
                }))
              : [],
          }));
          this.activeRouteId = parsed.activeRouteId || this.routes[0].id;
          this.filterMode = parsed.filterMode || 'single';
          this.mapStyle = parsed.mapStyle || 'dark';
          this.vertexSize = Math.min(32, Math.max(12, Number(parsed.vertexSize) || 32));
          this.showVertexNames = parsed.showVertexNames !== false;
          this.edgeLabelMode = ['street', 'weight', 'both', 'hidden'].includes(parsed.edgeLabelMode)
            ? parsed.edgeLabelMode
            : 'both';
          this.vertexLabelSize = Math.min(13, Math.max(7, Number(parsed.vertexLabelSize) || 8));
          this.edgeLabelSize = Math.min(13, Math.max(7, Number(parsed.edgeLabelSize) || 8.5));
          this.tripOrigin = parsed.tripOrigin || null;
          this.tripDestination = parsed.tripDestination || null;
          this.tripOriginQuery = this.tripOrigin?.query || '';
          this.tripDestinationQuery = this.tripDestination?.query || '';
          this.journeyGuideVisible = parsed.journeyGuideDismissed !== true;
          this.mapBearing = (((Number(parsed.mapBearing) || 0) % 360) + 360) % 360;
          this.sidebarTab = parsed.sidebarTab === 'editor' ? 'editor' : 'journey';
          this.$nextTick(() => setMapBearing(this.mapBearing));
          this.persist();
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
          edgeLabelMode: this.edgeLabelMode,
          vertexLabelSize: this.vertexLabelSize,
          edgeLabelSize: this.edgeLabelSize,
          tripOrigin: this.tripOrigin,
          tripDestination: this.tripDestination,
          journeyGuideDismissed: !this.journeyGuideVisible,
          mapBearing: this.mapBearing,
          sidebarTab: this.sidebarTab,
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
      }, 2600);
    },

    showGuide() {
      window.alert(
        [
          '📖 PANDUAN SINGKAT GRAPHROUTE STUDIO',
          '',
          '1. TENTUKAN TITIK AWAL & AKHIR (TAB PERJALANAN)',
          '   • Ketik nama lokasi lalu pilih saran dari daftar, tempel koordinat (lat, lng), atau klik tombol pin lalu klik langsung pada peta.',
          '   • Gunakan tombol tukar (⇅) untuk membalik titik awal & tujuan.',
          '',
          '2. EDIT MANUAL SIMPUL (TAB EDITOR)',
          '   • Klik di peta pada tab Editor untuk menambah simpul (V1, V2, ...).',
          '   • Geser pin di peta untuk menyesuaikan lokasi; jarak jalan otomatis dihitung ulang.',
          '',
          '3. SCREENSHOT LAPORAN BERSIH',
          '   • Pilih [Fokus 1 Rute], [Light (Cetak)], lalu [Clean Mode] atau [Unduh Peta A4].',
        ].join('\n')
      );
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
        this.locationSuggestions = [
          {
            id: 'coordinates',
            name: `Koordinat ${label}`,
            label: 'Gunakan Koordinat Ini',
            detail: label,
            ...coordinates,
          },
        ];
        return;
      }

      if (this.locationSuggestionsOpen) {
        locationSearchTimer = setTimeout(() => this.searchLocations(), 350);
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

    onJourneyInput(target, value) {
      const queryKey = target === 'origin' ? 'tripOriginQuery' : 'tripDestinationQuery';
      this[queryKey] = value;
      this[target === 'origin' ? 'tripOrigin' : 'tripDestination'] = null;
      this.journeyErrors[target] = '';
      this.journeySuggestions[target] = [];
      this.journeyRequestIds[target] += 1;
      const requestId = this.journeyRequestIds[target];

      clearTimeout(journeySearchTimers[target]);
      if (journeySearchControllers[target]) {
        journeySearchControllers[target].abort();
        delete journeySearchControllers[target];
      }

      const coordinates = parseCoordinatePair(value);
      if (coordinates) {
        this[target === 'origin' ? 'tripOrigin' : 'tripDestination'] = {
          ...coordinates,
          name: `Koordinat ${coordinates.lat.toFixed(5)}, ${coordinates.lng.toFixed(5)}`,
          query: value.trim(),
        };
        this.persist();
        return;
      }

      if (value.trim().length < 3) return;
      this.journeyLoading[target] = true;

      journeySearchTimers[target] = setTimeout(() => {
        const controller = new AbortController();
        journeySearchControllers[target] = controller;
        fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(value.trim())}&limit=6`, {
          signal: controller.signal,
          cache: 'no-store',
        })
          .then((response) => {
            if (!response.ok) throw new Error(`Photon HTTP ${response.status}`);
            return response.json();
          })
          .then((data) => {
            if (requestId !== this.journeyRequestIds[target]) return;
            const results = (data.features || []).map((feature) => {
              const [lng, lat] = feature.geometry.coordinates;
              const properties = feature.properties || {};
              const name = properties.name || properties.street || properties.city || value.trim();
              const city = properties.city || properties.district;
              return {
                id: `${properties.osm_type || 'place'}-${properties.osm_id || `${lat}-${lng}`}`,
                name,
                label: [properties.name, city, properties.state].filter(Boolean).join(', ') || name,
                detail: [properties.street, city]
                  .filter((part, index, parts) => part && parts.indexOf(part) === index && part !== name)
                  .join(' · '),
                lat,
                lng,
              };
            });
            this.journeySuggestions[target] = results;
            if (!results.length) {
              this.journeyErrors[target] = 'Lokasi tidak ditemukan. Coba kata kunci lebih spesifik atau klik di peta.';
            }
          })
          .catch((error) => {
            if (error.name !== 'AbortError' && requestId === this.journeyRequestIds[target]) {
              this.journeyErrors[target] = 'Pencarian lokasi gagal. Coba koordinat atau pilih langsung di peta.';
            }
          })
          .finally(() => {
            if (requestId === this.journeyRequestIds[target]) this.journeyLoading[target] = false;
            if (journeySearchControllers[target] === controller) delete journeySearchControllers[target];
          });
      }, 320);
    },

    chooseFirstJourneySuggestion(target) {
      const suggestions = this.journeySuggestions[target];
      if (suggestions && suggestions.length > 0) {
        this.selectJourneyLocation(target, suggestions[0]);
      }
    },

    selectJourneyLocation(target, location) {
      const queryKey = target === 'origin' ? 'tripOriginQuery' : 'tripDestinationQuery';
      this[queryKey] = location.label || location.name;
      this[target === 'origin' ? 'tripOrigin' : 'tripDestination'] = {
        lat: location.lat,
        lng: location.lng,
        name: location.name,
        query: this[queryKey],
      };
      this.journeySuggestions[target] = [];
      this.journeyErrors[target] = '';
      flyTo([location.lat, location.lng], 15);
      this.persist();
      this.showToast(`${target === 'origin' ? 'Titik Awal' : 'Titik Akhir'}: ${location.name}`);
    },

    swapTripLocations() {
      const prevOrigin = this.tripOrigin;
      const prevOriginQuery = this.tripOriginQuery;
      this.tripOrigin = this.tripDestination;
      this.tripOriginQuery = this.tripDestinationQuery;
      this.tripDestination = prevOrigin;
      this.tripDestinationQuery = prevOriginQuery;
      this.journeySuggestions = { origin: [], destination: [] };
      this.journeyErrors = { origin: '', destination: '' };
      this.persist();
      this.showToast('Posisi Titik Awal & Tujuan ditukar');
    },

    clearJourneyPoint(target) {
      if (target === 'origin') {
        this.tripOrigin = null;
        this.tripOriginQuery = '';
      } else {
        this.tripDestination = null;
        this.tripDestinationQuery = '';
      }
      this.journeySuggestions[target] = [];
      this.journeyErrors[target] = '';
      this.persist();
    },

    setMapPickTarget(target) {
      this.mapPickTarget = this.mapPickTarget === target ? null : target;
      if (this.mapPickTarget) {
        if (this.mobileViewport) this.sidebarOpen = false;
        this.showToast(
          `Klik langsung pada peta untuk menentukan ${this.mapPickTarget === 'origin' ? 'Titik Awal (Start)' : 'Titik Akhir (Tujuan)'}`
        );
      }
    },

    dismissJourneyGuide() {
      this.journeyGuideVisible = false;
      this.persist();
    },

    async generateFiveRoutes() {
      if (!this.tripOrigin || !this.tripDestination) {
        this.showToast('Pilih Titik Awal dan Titik Akhir terlebih dahulu.');
        return;
      }
      if (
        this.routes.some((route) => route.vertices.length) &&
        !window.confirm('Rute yang sudah tersimpan akan diganti. Lanjutkan membuat 5 alternatif?')
      ) {
        return;
      }

      this.generatingRoutes = true;
      try {
        const candidates = await fetchOsrmRouteCandidates(this.tripOrigin, this.tripDestination);
        if (!candidates.length) throw new Error('OSRM tidak menemukan rute untuk pasangan lokasi ini.');

        this.routes.forEach((route) => destroyRouteLayers(route.id));
        const generated = candidates.map((candidate, index) => {
          const route = blankRoute(index + 1);
          const graph = strategicRouteGraph(
            candidate,
            { lat: this.tripOrigin.lat, lng: this.tripOrigin.lng, name: this.tripOrigin.name || 'Titik Awal' },
            {
              lat: this.tripDestination.lat,
              lng: this.tripDestination.lng,
              name: this.tripDestination.name || 'Titik Tujuan',
            },
            () => uid('v')
          );
          return {
            ...route,
            name: `Rute Otomatis ${index + 1}`,
            vertices: graph.vertices,
            edges: graph.edges,
          };
        });
        while (generated.length < 5) generated.push(blankRoute(generated.length + 1));
        this.routes = generated;
        this.activeRouteId = this.routes[0].id;
        this.filterMode = 'single';
        this.mapPickTarget = null;
        this.coordinateDrafts = {};
        this.coordinateErrors = {};
        this.renderActiveLayers();
        this.persist();
        fitToRoute(structuredCloneRoute(this.routes[0]));
        this.showToast(
          candidates.length === 5
            ? 'Lima rute unik berhasil dibuat dan diurutkan'
            : `${candidates.length} rute unik ditemukan; sisanya tersedia sebagai rute kosong`
        );
      } catch (error) {
        this.showToast(error.message || 'Gagal membuat rute otomatis. Coba lagi.');
      } finally {
        this.generatingRoutes = false;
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
      this.routes.forEach((r) => hideRoute(r.id));
      beginLabelLayout(
        this.visibleRoutes.map((route) => structuredCloneRoute(route)),
        this.vertexSize
      );
      this.visibleRoutes.forEach((r) => {
        renderRoute(
          structuredCloneRoute(r),
          r.id === this.activeRouteId,
          (routeId, vertexId, lat, lng) => this.onVertexDragEnd(routeId, vertexId, lat, lng),
          (routeId, vertexId) => this.onVertexMarkerClick(routeId, vertexId),
          this.vertexSize,
          this.showVertexNames,
          this.edgeLabelMode,
          this.vertexLabelSize,
          this.edgeLabelSize,
          (routeId, vertexId, lat, lng, angle) => this.onVertexLabelDragEnd(routeId, vertexId, lat, lng, angle),
          (routeId, edgeIndex, lat, lng, angle) => this.onEdgeLabelDragEnd(routeId, edgeIndex, lat, lng, angle)
        );
        showRoute(r.id);
      });
      completeLabelLayout();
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

    setVertexNamesVisible(visible) {
      this.showVertexNames = visible;
      this.renderActiveLayers();
      this.persist();
    },

    setEdgeLabelMode(mode) {
      if (!['street', 'weight', 'both', 'hidden'].includes(mode)) return;
      this.edgeLabelMode = mode;
      this.renderActiveLayers();
      this.persist();
    },

    setVertexLabelSize(size) {
      this.vertexLabelSize = Math.min(13, Math.max(7, Number(size) || 8));
      this.renderActiveLayers();
      this.persist();
    },

    setEdgeLabelSize(size) {
      this.edgeLabelSize = Math.min(13, Math.max(7, Number(size) || 8.5));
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
      this.showVertexNames = true;
      this.edgeLabelMode = 'both';
      this.vertexLabelSize = 8;
      this.edgeLabelSize = 8.5;
      this.tripOrigin = null;
      this.tripDestination = null;
      this.tripOriginQuery = '';
      this.tripDestinationQuery = '';
      this.journeyGuideVisible = true;
      this.mapPickTarget = null;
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
      // 1. Jika user sedang dalam mode memilih titik awal/akhir dari tab Perjalanan
      if (this.mapPickTarget) {
        const target = this.mapPickTarget;
        const query = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
        this[target === 'origin' ? 'tripOriginQuery' : 'tripDestinationQuery'] = query;
        this[target === 'origin' ? 'tripOrigin' : 'tripDestination'] = {
          lat,
          lng,
          name: target === 'origin' ? 'Titik Awal' : 'Titik Tujuan',
          query,
        };
        this.mapPickTarget = null;
        if (this.mobileViewport) this.sidebarOpen = true;
        this.persist();
        this.showToast(`${target === 'origin' ? 'Titik Awal' : 'Titik Akhir'} dipilih dari peta`);
        return;
      }

      // 2. Jika berada di tab 'journey' dan belum klik tombol pin, bantu user langsung mengisi Titik Awal lalu Titik Akhir
      if (this.sidebarTab === 'journey') {
        const query = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
        if (!this.tripOrigin) {
          this.tripOriginQuery = query;
          this.tripOrigin = { lat, lng, name: 'Titik Awal', query };
          this.persist();
          this.showToast('Titik Awal ditetapkan! Klik lagi di peta untuk Titik Akhir.');
          return;
        }
        if (!this.tripDestination) {
          this.tripDestinationQuery = query;
          this.tripDestination = { lat, lng, name: 'Titik Akhir', query };
          this.persist();
          this.showToast('Titik Akhir ditetapkan! Klik "Buat 5 Alternatif Rute".');
          return;
        }
      }

      // 3. Mode Editor manual: tambahkan simpul ke rute aktif
      if (!this.activeRoute) return;
      this.addVertex(this.activeRoute.id, lat, lng);
    },

    addVertex(routeId, lat, lng, insertIndex = null, name = '') {
      const route = this.routes.find((r) => r.id === routeId);
      if (!route) return;
      const vertex = { id: uid('v'), lat, lng, name, labelLat: null, labelLng: null, labelAngle: 0 };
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

      const [movedRoute] = this.routes.splice(fromIndex, 1);
      this.routes.splice(toIndex, 0, movedRoute);

      this.routes.forEach((route, idx) => {
        route.shortName = `P${idx + 1}`;
      });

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
        this.renderActiveLayers();
      }
      this.persist();
    },

    setVertexCoordinateDraft(vertexId, value) {
      this.coordinateDrafts[vertexId] = value;
      this.coordinateErrors[vertexId] = '';
    },

    commitVertexCoordinates(routeId, vertexId, value) {
      const coordinates = parseCoordinatePair(value);
      const route = this.routes.find((item) => item.id === routeId);
      const vertex = route && route.vertices.find((item) => item.id === vertexId);
      if (!vertex) return false;
      if (!coordinates) {
        this.coordinateErrors[vertexId] = 'Format koordinat tidak valid (lat, lng).';
        return false;
      }
      this.coordinateErrors[vertexId] = '';
      this.coordinateDrafts[vertexId] = `${coordinates.lat.toFixed(5)}, ${coordinates.lng.toFixed(5)}`;
      if (vertex.lat === coordinates.lat && vertex.lng === coordinates.lng) return true;
      vertex.lat = coordinates.lat;
      vertex.lng = coordinates.lng;
      vertex.labelLat = undefined;
      vertex.labelLng = undefined;
      vertex.labelAngle = 0;
      vertex.autoGenerated = false;
      this.recomputeAndRender(routeId);
      return true;
    },

    onVertexDragEnd(routeId, vertexId, lat, lng) {
      const route = this.routes.find((r) => r.id === routeId);
      const vertex = route && route.vertices.find((v) => v.id === vertexId);
      if (!vertex) return;
      vertex.lat = lat;
      vertex.lng = lng;
      vertex.autoGenerated = false;
      this.recomputeAndRender(routeId);
    },

    onVertexLabelDragEnd(routeId, vertexId, lat, lng, angle) {
      const route = this.routes.find((r) => r.id === routeId);
      const vertex = route && route.vertices.find((v) => v.id === vertexId);
      if (!vertex) return;
      vertex.labelLat = lat;
      vertex.labelLng = lng;
      if (Number.isFinite(angle)) vertex.labelAngle = (((angle % 360) + 360) % 360);
      this.persist();
    },

    onEdgeLabelDragEnd(routeId, edgeIndex, lat, lng, angle) {
      const route = this.routes.find((r) => r.id === routeId);
      const edge = route && route.edges[edgeIndex];
      if (!edge) return;
      edge.labelLat = lat;
      edge.labelLng = lng;
      if (Number.isFinite(angle)) edge.labelAngle = (((angle % 360) + 360) % 360);
      this.persist();
    },

    onVertexMarkerClick(routeId, vertexId) {
      this.setActiveRoute(routeId);
      this.sidebarTab = 'editor';
      this.editingVertexKey = `${routeId}::${vertexId}`;
      this.$nextTick(() => {
        const el = document.getElementById(`vertex-row-${vertexId}`);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    },

    // ------------------------------------------------- OSRM recomputation
    async recomputeAndRender(routeId) {
      this.persist();
      this.renderActiveLayers();
      await this.recomputeEdges(routeId);
    },

    async recomputeImportedRoutes() {
      this.renderActiveLayers();
      const routesNeedingEdges = this.routes.filter(
        (route) =>
          route.vertices.length > 1 &&
          (route.edges.length !== route.vertices.length - 1 || route.edges.some((edge) => !edge.streetName))
      );
      await Promise.all(routesNeedingEdges.map((route) => this.recomputeAndRender(route.id)));
    },

    async splitEdgeAtStreetChanges(routeId, edgeIndex) {
      const route = this.routes.find((item) => item.id === routeId);
      const from = route?.vertices[edgeIndex];
      const to = route?.vertices[edgeIndex + 1];
      if (!route || !from || !to) return;
      const result = await fetchOsrmEdge(from.lat, from.lng, to.lat, to.lng);
      if (result.fallback || !result.steps?.length) {
        this.showToast('Simpang sisi ini belum dapat dihitung dari OSRM.');
        return;
      }
      const graph = strategicRouteGraph(
        { distanceKm: result.distanceKm, geometry: result.geometry, steps: result.steps, fallback: false },
        { ...from },
        { ...to },
        () => uid('v')
      );
      if (graph.vertices.length <= 2) {
        this.showToast('Tidak ditemukan pergantian jalan utama pada sisi ini.');
        return;
      }
      const previousEdge = route.edges[edgeIndex];
      if (Number.isFinite(previousEdge?.labelLat) && Number.isFinite(previousEdge?.labelLng)) {
        graph.edges[0].labelLat = previousEdge.labelLat;
        graph.edges[0].labelLng = previousEdge.labelLng;
      }
      route.vertices.splice(edgeIndex + 1, 0, ...graph.vertices.slice(1, -1));
      route.edges.splice(edgeIndex, 1, ...graph.edges);
      this.renderActiveLayers();
      this.persist();
      this.showToast(`${graph.vertices.length - 2} simpul persimpangan ditambahkan`);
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

      const baseVertices = route.vertices.filter((vertex) => !vertex.autoGenerated || vertex.routeWaypoint);
      const previousAutoVertices = new Map(
        route.vertices.filter((vertex) => vertex.autoGenerated).map((vertex) => [vertex.id, vertex])
      );
      const savedLabelPositions = new Map();
      route.edges.forEach((edge, index) => {
        const fromId = edge.sourceFromVertexId || baseVertices[Math.min(index, baseVertices.length - 2)]?.id;
        const toId = edge.sourceToVertexId || baseVertices[Math.min(index + 1, baseVertices.length - 1)]?.id;
        const key = `${fromId}::${toId}::${edge.stepIndex || 0}`;
        if (Number.isFinite(edge.labelLat) && Number.isFinite(edge.labelLng)) {
          savedLabelPositions.set(key, {
            labelLat: edge.labelLat,
            labelLng: edge.labelLng,
            ...(Number.isFinite(edge.labelAngle) ? { labelAngle: edge.labelAngle } : {}),
          });
        }
      });

      const pairs = [];
      for (let i = 0; i < baseVertices.length - 1; i++) {
        pairs.push([baseVertices[i], baseVertices[i + 1]]);
      }

      route.vertices = baseVertices;
      route.edges = pairs.map(([a, b]) => ({
        distanceKm: haversineDistanceKm(a.lat, a.lng, b.lat, b.lng),
        streetName: 'Jalan Penghubung',
        geometry: [
          [a.lat, a.lng],
          [b.lat, b.lng],
        ],
        fallback: true,
        labelLat: null,
        labelLng: null,
        labelAngle: null,
        sourceFromVertexId: a.id,
        sourceToVertexId: b.id,
        stepIndex: 0,
        ...savedLabelPositions.get(`${a.id}::${b.id}::0`),
      }));

      try {
        const results = await Promise.all(pairs.map(([a, b]) => fetchOsrmEdge(a.lat, a.lng, b.lat, b.lng)));

        if (!isCurrentRequest(routeId, version)) return;

        const expandedVertices = baseVertices.length ? [baseVertices[0]] : [];
        const expandedEdges = [];
        results.forEach((result, pairIndex) => {
          const [from, to] = pairs[pairIndex];
          const graph = strategicRouteGraph(result, { ...from }, { ...to }, () => uid('v'));
          const intermediateVertices = graph.vertices.slice(1, -1).map((vertex, index) => {
            const vertexId = `auto-${from.id}-${to.id}-${index}`;
            const oldVertex = previousAutoVertices.get(vertexId);
            return {
              ...vertex,
              id: vertexId,
              name: oldVertex?.name || vertex.name,
              autoGenerated: true,
              routeWaypoint: false,
              ...(Number.isFinite(oldVertex?.labelLat) ? { labelLat: oldVertex.labelLat } : {}),
              ...(Number.isFinite(oldVertex?.labelLng) ? { labelLng: oldVertex.labelLng } : {}),
            };
          });
          graph.edges.forEach((edge, edgeIndex) => {
            const edgeKey = `${from.id}::${to.id}::${edgeIndex}`;
            expandedEdges.push({
              ...edge,
              sourceFromVertexId: from.id,
              sourceToVertexId: to.id,
              stepIndex: edgeIndex,
              labelLat: null,
              labelLng: null,
              labelAngle: null,
              ...savedLabelPositions.get(edgeKey),
            });
          });
          expandedVertices.push(...intermediateVertices);
          expandedVertices.push(to);
        });

        route.vertices = expandedVertices;
        route.edges = expandedEdges;
      } finally {
        if (isCurrentRequest(routeId, version)) {
          route.loading = false;
          this.renderActiveLayers();
          this.persist();
        }
      }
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
        showVertexNames: this.showVertexNames,
        edgeLabelMode: this.edgeLabelMode,
        vertexLabelSize: this.vertexLabelSize,
        edgeLabelSize: this.edgeLabelSize,
        tripOrigin: this.tripOrigin,
        tripDestination: this.tripDestination,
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

    async downloadMapPng() {
      if (this.mapExporting) return;

      this.mapExporting = true;

      try {
        // Ambil bearing aktual dari leaflet-rotate.
        const liveBearing = getMapBearing();

        // Sinkronkan state Alpine.
        this.mapBearing = liveBearing;

        const image = await exportMapPng(
          this.activeRoute
            ? structuredCloneRoute(this.activeRoute)
            : null,
          (msg) => this.showToast(msg),
          liveBearing
        );

        const link = document.createElement('a');

        link.href = image;
        link.download = `graphroute-peta-a4-${new Date()
          .toISOString()
          .slice(0, 10)}.png`;

        document.body.appendChild(link);
        link.click();
        link.remove();

        this.showToast('Peta A4 berhasil diunduh');
      } catch (error) {
        console.error(
          'GraphRoute Studio: gagal mengekspor peta.',
          error
        );

        this.showToast(
          'Ekspor peta gagal. Coba gunakan Tile Light.'
        );
      } finally {
        this.mapExporting = false;
      }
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
          vertices: Array.isArray(r.vertices)
            ? r.vertices.map((v) => ({
                ...v,
                id: v.id || uid('v'),
                labelLat: Number.isFinite(v.labelLat) ? v.labelLat : null,
                labelLng: Number.isFinite(v.labelLng) ? v.labelLng : null,
                labelAngle: Number.isFinite(v.labelAngle) ? v.labelAngle : 0,
              }))
            : [],
          edges: Array.isArray(r.edges)
            ? r.edges.map((edge) => ({
                ...edge,
                labelLat: Number.isFinite(edge.labelLat) ? edge.labelLat : null,
                labelLng: Number.isFinite(edge.labelLng) ? edge.labelLng : null,
                labelAngle: Number.isFinite(edge.labelAngle) ? edge.labelAngle : null,
              }))
            : [],
          color: r.color || ROUTE_PALETTE[i % ROUTE_PALETTE.length],
        }));
        this.activeRouteId =
          parsed.activeRouteId && this.routes.some((r) => r.id === parsed.activeRouteId)
            ? parsed.activeRouteId
            : this.routes[0]?.id || null;
        this.filterMode = parsed.filterMode === 'all' ? 'all' : 'single';
        this.showVertexNames = parsed.showVertexNames !== false;
        this.tripOrigin = parsed.tripOrigin || this.tripOrigin;
        this.tripDestination = parsed.tripDestination || this.tripDestination;
        this.tripOriginQuery = this.tripOrigin?.query || '';
        this.tripDestinationQuery = this.tripDestination?.query || '';
        if (parsed.mapStyle === 'light' || parsed.mapStyle === 'dark') {
          this.mapStyle = parsed.mapStyle;
          setMapStyle(this.mapStyle);
        }
        this.edgeLabelMode = ['street', 'weight', 'both', 'hidden'].includes(parsed.edgeLabelMode)
          ? parsed.edgeLabelMode
          : this.edgeLabelMode;
        if (Number.isFinite(Number(parsed.vertexLabelSize)))
          this.vertexLabelSize = Math.min(13, Math.max(7, Number(parsed.vertexLabelSize)));
        if (Number.isFinite(Number(parsed.edgeLabelSize)))
          this.edgeLabelSize = Math.min(13, Math.max(7, Number(parsed.edgeLabelSize)));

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
      } catch {
        this.showToast('Gagal menyalin — salin manual dari kotak teks');
      }
    },

    updateEdgeName(routeId, edgeIndex, name) {
      const route = this.routes.find((item) => item.id === routeId);
      const edge = route && route.edges[edgeIndex];
      if (!edge) return;
      edge.streetName = name.trim();
      this.renderActiveLayers();
      this.persist();
    },

    setMapBearing(degrees) {
      const normalized = (((Number(degrees) || 0) % 360) + 360) % 360;
      this.mapBearing = normalized;
      setMapBearing(normalized);
      clearTimeout(this._bearingRenderTimer);
      this._bearingRenderTimer = setTimeout(() => {
        this.renderActiveLayers();
      }, 120);
      this.persist();
    },

    resetMapBearing() {
      clearTimeout(this._bearingRenderTimer);
      this.mapBearing = 0;
      resetMapBearing();
      setTimeout(() => {
        this.renderActiveLayers();
      }, 280);
      this.persist();
    },

    setSidebarTab(tab) {
      if (!['journey', 'editor'].includes(tab)) return;
      this.sidebarTab = tab;
      this.persist();
    },
  };
}

function structuredCloneRoute(route) {
  return {
    id: route.id,
    shortName: route.shortName,
    name: route.name,
    color: route.color,
    loading: !!route.loading,
    vertices: route.vertices.map((v) => ({
      id: v.id,
      lat: v.lat,
      lng: v.lng,
      name: v.name || '',
      ...(v.autoGenerated ? { autoGenerated: true } : {}),
      ...(v.routeWaypoint ? { routeWaypoint: true } : {}),
      labelAngle: Number.isFinite(v.labelAngle) ? v.labelAngle : 0,
      labelLat: Number.isFinite(v.labelLat) ? v.labelLat : null,
      labelLng: Number.isFinite(v.labelLng) ? v.labelLng : null,
    })),
    edges: route.edges.map((e) => ({
      distanceKm: e.distanceKm,
      streetName: e.streetName || 'Jalan Penghubung',
      geometry: e.geometry ? e.geometry.map(([lat, lng]) => [lat, lng]) : [],
      fallback: !!e.fallback,
      ...(e.sourceFromVertexId ? { sourceFromVertexId: e.sourceFromVertexId } : {}),
      ...(e.sourceToVertexId ? { sourceToVertexId: e.sourceToVertexId } : {}),
      ...(Number.isFinite(e.stepIndex) ? { stepIndex: e.stepIndex } : {}),
      labelAngle: Number.isFinite(e.labelAngle) ? e.labelAngle : null,
      labelLat: Number.isFinite(e.labelLat) ? e.labelLat : null,
      labelLng: Number.isFinite(e.labelLng) ? e.labelLng : null,
    })),
  };
}