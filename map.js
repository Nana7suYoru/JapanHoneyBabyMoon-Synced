/* ==========================================================================
   Japan 2027 — map.js
   Smart Hybrid Map: MapLibre GL JS 5.1.0 + OpenFreeMap Vector Street Map
   (English + Japanese bilingual labels, no API key required, unpkg -> jsDelivr)
   with automatic fallback to a pan/zoom Offline SVG Japan Route Map.

   - Never flips toolbar text or hides #mapSvgHost until MapLibre is ready.
   - Groups co-located stops (~15m / ~0.00015 deg) into combined pill pins
     (e.g., "3–4" or "3,4") with top-docked switcher tabs (#3, #4),
     Prev/Next controls, and automatic cycling on repeat taps in BOTH modes.
   ========================================================================== */

(function (global) {
  'use strict';

  const CLUSTER_DEG_THRESHOLD = 0.00015; /* ~15m */
  const CDN_TIMEOUT_MS = 7500;

  const MAPLIBRE_CDNS = [
    {
      name: 'unpkg',
      css: 'https://unpkg.com/maplibre-gl@5.1.0/dist/maplibre-gl.css',
      js: 'https://unpkg.com/maplibre-gl@5.1.0/dist/maplibre-gl.js'
    },
    {
      name: 'jsDelivr',
      css: 'https://cdn.jsdelivr.net/npm/maplibre-gl@5.1.0/dist/maplibre-gl.css',
      js: 'https://cdn.jsdelivr.net/npm/maplibre-gl@5.1.0/dist/maplibre-gl.js'
    }
  ];

  const OPENFREEMAP_STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty';
  const ROUTE_SOURCE_ID = 'trip-route-src';
  const ROUTE_LAYER_ID = 'trip-route-line';

  /* Simplified Japan coastline polygons [lat, lng] for offline SVG context */
  const JAPAN_SHAPES = [
    /* Hokkaido */
    [
      [45.45, 141.68], [44.6, 142.9], [44.0, 144.2], [43.35, 145.6],
      [42.95, 144.4], [42.0, 143.2], [42.65, 141.5], [41.75, 140.75],
      [41.45, 140.1], [42.2, 139.85], [43.25, 140.4], [43.9, 141.65]
    ],
    /* Honshu */
    [
      [41.25, 140.35], [41.42, 141.45], [40.52, 141.55], [39.65, 142.02],
      [38.26, 141.05], [37.05, 140.95], [35.72, 140.86], [35.15, 140.32],
      [35.44, 139.65], [34.62, 138.9], [34.68, 137.45], [34.28, 136.85],
      [33.48, 135.76], [34.4, 135.1], [34.65, 134.15], [34.35, 132.45],
      [33.95, 130.92], [34.45, 131.35], [35.48, 133.05], [35.65, 135.05],
      [36.58, 136.62], [37.35, 137.05], [36.9, 137.75], [37.92, 139.05],
      [39.72, 140.05], [40.82, 140.3]
    ],
    /* Shikoku */
    [
      [34.34, 134.05], [33.85, 134.62], [33.25, 134.18], [33.55, 133.53],
      [32.78, 132.98], [33.35, 132.35], [33.85, 132.72], [34.15, 133.65]
    ],
    /* Kyushu */
    [
      [33.9, 130.95], [33.25, 131.72], [32.35, 131.65], [31.35, 131.05],
      [31.02, 130.65], [31.58, 130.25], [32.45, 130.15], [32.75, 129.82],
      [33.25, 129.55], [33.62, 130.35]
    ]
  ];

  const JAPAN_CITIES = [
    { name: 'Sapporo', lat: 43.0618, lng: 141.3545 },
    { name: 'Aomori', lat: 40.8222, lng: 140.7474 },
    { name: 'Hachinohe', lat: 40.5123, lng: 141.4884 },
    { name: 'Tokyo', lat: 35.6812, lng: 139.7671 },
    { name: 'Kanazawa', lat: 36.5613, lng: 136.6562 },
    { name: 'Kyoto', lat: 35.0116, lng: 135.7681 },
    { name: 'Osaka', lat: 34.6937, lng: 135.5023 },
    { name: 'Fukuoka', lat: 33.5902, lng: 130.4017 },
    { name: 'Nagasaki', lat: 32.7503, lng: 129.8777 }
  ];

  /* Equirectangular projection tuned to Japan's midpoint (~37.5°N) */
  const PROJ_COS = Math.cos((37.5 * Math.PI) / 180);
  const PROJ_MIN_LNG = 128.0;
  const PROJ_MAX_LNG = 146.5;
  const PROJ_MIN_LAT = 30.2;
  const PROJ_MAX_LAT = 46.0;
  const PROJ_SCALE = 1000 / ((PROJ_MAX_LNG - PROJ_MIN_LNG) * PROJ_COS);

  function project(lat, lng) {
    return {
      x: (lng - PROJ_MIN_LNG) * PROJ_COS * PROJ_SCALE,
      y: (PROJ_MAX_LAT - lat) * PROJ_SCALE
    };
  }

  const FULL_JAPAN_TOP_LEFT = project(PROJ_MAX_LAT, PROJ_MIN_LNG);
  const FULL_JAPAN_BOTTOM_RIGHT = project(PROJ_MIN_LAT, PROJ_MAX_LNG);
  const FULL_JAPAN_BOX = {
    x: FULL_JAPAN_TOP_LEFT.x,
    y: FULL_JAPAN_TOP_LEFT.y,
    w: FULL_JAPAN_BOTTOM_RIGHT.x - FULL_JAPAN_TOP_LEFT.x,
    h: FULL_JAPAN_BOTTOM_RIGHT.y - FULL_JAPAN_TOP_LEFT.y
  };

  /* Internal state */
  const state = {
    initialized: false,
    activeMode: 'svg', /* 'svg' | 'leaflet' (kept as 'leaflet' token for API compat) */
    glState: 'idle', /* 'idle' | 'loading' | 'ready' | 'failed' */
    glLoadPromise: null,
    glMap: null,
    glStyleLoaded: false,
    glMarkerMap: new Map(),

    stops: [],
    clusters: [],
    title: '',
    activeClusterId: null,
    activeMemberIdx: 0,
    onSelectStop: null,
    onEditStop: null,

    svgBaseBox: { x: FULL_JAPAN_BOX.x, y: FULL_JAPAN_BOX.y, w: FULL_JAPAN_BOX.w, h: FULL_JAPAN_BOX.h },
    svgViewBox: { x: FULL_JAPAN_BOX.x, y: FULL_JAPAN_BOX.y, w: FULL_JAPAN_BOX.w, h: FULL_JAPAN_BOX.h },
    svgEl: null,
    isDragging: false,
    dragMoved: false,
    dragStartX: 0,
    dragStartY: 0,
    dragStartBox: null
  };

  let dom = {};

  function qs(id) {
    return document.getElementById(id);
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function parseCoords(item) {
    if (!item || typeof item !== 'object') return null;
    let lat = null;
    let lng = null;

    if (Array.isArray(item.coords) && item.coords.length >= 2) {
      lat = Number(item.coords[0]);
      lng = Number(item.coords[1]);
    } else if (item.location && typeof item.location === 'object') {
      lat = Number(item.location.lat);
      lng = Number(item.location.lng != null ? item.location.lng : item.location.lon);
    } else {
      lat = Number(item.lat != null ? item.lat : item.latitude);
      lng = Number(
        item.lng != null
          ? item.lng
          : item.lon != null
            ? item.lon
            : item.longitude
      );
    }

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
    if (lat === 0 && lng === 0) return null;
    return { lat: lat, lng: lng };
  }

  function normalizeStops(rawStops) {
    if (!Array.isArray(rawStops)) return [];
    const list = [];
    for (let i = 0; i < rawStops.length; i += 1) {
      const s = rawStops[i];
      if (!s || typeof s !== 'object') continue;
      const c = parseCoords(s);
      if (!c) continue;
      const num = Number.isFinite(Number(s.displayNum))
        ? Number(s.displayNum)
        : Number.isFinite(Number(s.order))
          ? Number(s.order)
          : i + 1;

      list.push({
        id: s.id != null ? String(s.id) : 'stop-' + i,
        index: i,
        num: num,
        title: s.title || s.name || 'Stop #' + num,
        time: s.time || s.startTime || '',
        subtitle: s.subtitle || s.address || s.area || s.locationName || '',
        notes: s.notes || s.note || s.description || '',
        category: s.category || s.type || '',
        urgent: Boolean(s.urgent || s.isUrgent || s.allergyWarning),
        isHotel: Boolean(s.isHotel || s.type === 'hotel' || s.category === 'hotel' || s.cat === 'hotel'),
        mapUrl: s.mapUrl || s.exactLink || s.googleMapsUrl || '',
        url: s.url || s.officialUrl || '',
        lat: c.lat,
        lng: c.lng,
        raw: s
      });
    }
    return list;
  }

  /* Format cluster pill text: consecutive -> "3–4", non-consecutive -> "2,5" */
  function formatClusterLabel(stops) {
    if (stops.length === 1) return String(stops[0].num);
    const nums = stops.map(function (s) { return s.num; }).sort(function (a, b) { return a - b; });
    let consecutive = true;
    for (let i = 1; i < nums.length; i += 1) {
      if (nums[i] !== nums[i - 1] + 1) {
        consecutive = false;
        break;
      }
    }
    if (consecutive) {
      return nums[0] + '–' + nums[nums.length - 1];
    }
    return nums.join(',');
  }

  /* Group stops within ~15m (~0.00015 deg) into combined pill clusters */
  function buildClusters(stops) {
    const clusters = [];
    for (let i = 0; i < stops.length; i += 1) {
      const stop = stops[i];
      let target = null;

      for (let j = 0; j < clusters.length; j += 1) {
        const cl = clusters[j];
        const dLat = Math.abs(stop.lat - cl.lat);
        const dLng = Math.abs(stop.lng - cl.lng);
        if (Math.hypot(dLat, dLng) <= CLUSTER_DEG_THRESHOLD) {
          target = cl;
          break;
        }
      }

      if (target) {
        target.stops.push(stop);
        let sumLat = 0;
        let sumLng = 0;
        for (let k = 0; k < target.stops.length; k += 1) {
          sumLat += target.stops[k].lat;
          sumLng += target.stops[k].lng;
        }
        target.lat = sumLat / target.stops.length;
        target.lng = sumLng / target.stops.length;
        target.urgent = target.urgent || stop.urgent;
        target.isHotel = target.isHotel && stop.isHotel;
      } else {
        clusters.push({
          id: 'cl-' + clusters.length,
          lat: stop.lat,
          lng: stop.lng,
          stops: [stop],
          urgent: stop.urgent,
          isHotel: stop.isHotel,
          label: String(stop.num)
        });
      }
    }

    for (let i = 0; i < clusters.length; i += 1) {
      clusters[i].label = formatClusterLabel(clusters[i].stops);
    }
    return clusters;
  }

  function findClusterById(clusterId) {
    for (let i = 0; i < state.clusters.length; i += 1) {
      if (state.clusters[i].id === clusterId) return state.clusters[i];
    }
    return null;
  }

  function findClusterForStop(stopIdOrIndex) {
    for (let i = 0; i < state.clusters.length; i += 1) {
      const cl = state.clusters[i];
      for (let j = 0; j < cl.stops.length; j += 1) {
        const st = cl.stops[j];
        if (st.id === String(stopIdOrIndex) || st.index === stopIdOrIndex || st.num === stopIdOrIndex) {
          return { cluster: cl, memberIdx: j };
        }
      }
    }
    return null;
  }

  /* ------------------------------------------------------------------------
     UI Sync: Toolbar Button, Status Pill & Host Visibility
     Critical: NEVER hides #mapSvgHost or flips button text until MapLibre
     is genuinely initialized and ready.
     ------------------------------------------------------------------------ */
  function syncToolbarUI() {
    if (!dom.modeBtn || !dom.statusEl || !dom.svgHost || !dom.leafletHost) return;

    const glReady = state.glState === 'ready' && Boolean(state.glMap);
    const showingGl = state.activeMode === 'leaflet' && glReady;

    if (showingGl) {
      dom.leafletHost.classList.remove('hidden');
      dom.svgHost.classList.add('hidden');
      if (dom.svgControls) dom.svgControls.classList.add('hidden');
      dom.modeBtn.textContent = '🗺️ Switch to Offline SVG';
      dom.modeBtn.disabled = false;
      dom.statusEl.className = 'map-status is-online';
      dom.statusEl.textContent = 'Street Map (EN+JP)';
      return;
    }

    /* Always keep SVG visible whenever Street Map is not active/ready */
    dom.svgHost.classList.remove('hidden');
    dom.leafletHost.classList.add('hidden');
    if (dom.svgControls) dom.svgControls.classList.remove('hidden');

    if (state.glState === 'loading') {
      dom.modeBtn.textContent = '⏳ Loading Street Map…';
      dom.modeBtn.disabled = true;
      dom.statusEl.className = 'map-status is-loading';
      dom.statusEl.textContent = 'Offline SVG active';
    } else if (glReady) {
      dom.modeBtn.textContent = '🌍 Switch to Street Map';
      dom.modeBtn.disabled = false;
      dom.statusEl.className = 'map-status is-online';
      dom.statusEl.textContent = 'Offline SVG Map';
    } else if (!navigator.onLine) {
      dom.modeBtn.textContent = '🗺️ Offline SVG Map';
      dom.modeBtn.disabled = true;
      dom.statusEl.className = 'map-status is-offline';
      dom.statusEl.textContent = 'Offline Mode';
    } else {
      dom.modeBtn.textContent = '🔄 Retry Street Map';
      dom.modeBtn.disabled = false;
      dom.statusEl.className = 'map-status is-offline';
      dom.statusEl.textContent = 'Offline SVG (CDN fallback)';
    }
  }

  /* ------------------------------------------------------------------------
     Dynamic MapLibre GL JS 5.1.0 Loader (unpkg.com -> fallback cdn.jsdelivr.net)
     ------------------------------------------------------------------------ */
  function loadStylesheet(href, timeoutMs) {
    return new Promise(function (resolve, reject) {
      const existing = document.querySelector('link[data-maplibre-css="1"]');
      if (existing) existing.remove();

      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = href;
      link.setAttribute('data-maplibre-css', '1');

      let done = false;
      const timer = setTimeout(function () {
        if (done) return;
        done = true;
        link.remove();
        reject(new Error('CSS timeout: ' + href));
      }, timeoutMs);

      link.onload = function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      link.onerror = function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        link.remove();
        reject(new Error('CSS failed: ' + href));
      };
      document.head.appendChild(link);
    });
  }

  function loadScript(src, timeoutMs) {
    return new Promise(function (resolve, reject) {
      const existing = document.querySelector('script[data-maplibre-js="1"]');
      if (existing) existing.remove();

      const script = document.createElement('script');
      script.src = src;
      script.async = true;
      script.setAttribute('data-maplibre-js', '1');

      let done = false;
      const timer = setTimeout(function () {
        if (done) return;
        done = true;
        script.remove();
        reject(new Error('Script timeout: ' + src));
      }, timeoutMs);

      script.onload = function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (typeof global.maplibregl !== 'undefined' && typeof global.maplibregl.Map === 'function') {
          resolve(global.maplibregl);
        } else {
          reject(new Error('MapLibre global missing after load'));
        }
      };
      script.onerror = function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        script.remove();
        reject(new Error('Script failed: ' + src));
      };
      document.head.appendChild(script);
    });
  }

  /* Apply English + Japanese stacked labels to all named symbol layers */
  function applyBilingualLabels(map) {
    if (!map || typeof map.getStyle !== 'function') return;
    const style = map.getStyle();
    if (!style || !Array.isArray(style.layers)) return;

    const enExpr = ['coalesce', ['get', 'name:en'], ['get', 'name:latin'], ['get', 'name'], ''];
    const jpExpr = ['coalesce', ['get', 'name:ja'], ['get', 'name:nonlatin'], ['get', 'name'], ''];

    const stackedPointExpr = [
      'case',
      ['all', ['!=', enExpr, ''], ['!=', jpExpr, ''], ['!=', enExpr, jpExpr]],
      ['concat', enExpr, '\n', jpExpr],
      enExpr
    ];

    const inlineRoadExpr = [
      'case',
      ['all', ['!=', enExpr, ''], ['!=', jpExpr, ''], ['!=', enExpr, jpExpr]],
      ['concat', enExpr, ' · ', jpExpr],
      enExpr
    ];

    for (let i = 0; i < style.layers.length; i += 1) {
      const layer = style.layers[i];
      if (!layer || layer.type !== 'symbol' || !layer.layout || !layer.layout['text-field']) {
        continue;
      }
      const tfStr = JSON.stringify(layer.layout['text-field']);
      /* Skip pure route shields / house numbers that don't display place names */
      if (tfStr.indexOf('name') === -1) continue;

      const isLine = layer.layout['symbol-placement'] === 'line';
      try {
        map.setLayoutProperty(layer.id, 'text-field', isLine ? inlineRoadExpr : stackedPointExpr);
      } catch (_) {
        /* ignore layers that reject runtime text-field updates */
      }
    }
  }

  async function ensureMapLibreLoaded() {
    if (state.glState === 'ready' && state.glMap) {
      return true;
    }
    if (state.glLoadPromise) {
      return state.glLoadPromise;
    }
    if (!navigator.onLine) {
      state.glState = 'failed';
      state.activeMode = 'svg';
      syncToolbarUI();
      return false;
    }

    state.glState = 'loading';
    syncToolbarUI();

    state.glLoadPromise = (async function () {
      try {
        if (typeof global.maplibregl === 'undefined' || typeof global.maplibregl.Map !== 'function') {
          let loaded = false;
          for (let i = 0; i < MAPLIBRE_CDNS.length; i += 1) {
            const cdn = MAPLIBRE_CDNS[i];
            try {
              await Promise.all([
                loadStylesheet(cdn.css, CDN_TIMEOUT_MS),
                loadScript(cdn.js, CDN_TIMEOUT_MS)
              ]);
              loaded = true;
              break;
            } catch (_) {
              /* Try next CDN */
            }
          }
          if (!loaded) {
            throw new Error('All MapLibre CDNs failed or timed out');
          }
        }

        initMapLibreInstance();
        state.glState = 'ready';
        state.activeMode = 'leaflet';
        syncToolbarUI();
        renderGlLayers();
        setTimeout(function () {
          invalidateSize();
          fitRoute();
        }, 80);
        return true;
      } catch (_) {
        state.glState = 'failed';
        state.activeMode = 'svg';
        syncToolbarUI();
        return false;
      } finally {
        state.glLoadPromise = null;
      }
    })();

    return state.glLoadPromise;
  }

  function initMapLibreInstance() {
    if (state.glMap || !dom.leafletHost) return;
    const ml = global.maplibregl;
    const map = new ml.Map({
      container: dom.leafletHost,
      style: OPENFREEMAP_STYLE_URL,
      center: [139.7671, 35.6812], /* [lng, lat] */
      zoom: 5.5,
      attributionControl: true
    });

    map.addControl(new ml.NavigationControl({ showCompass: false }), 'top-left');

    map.on('style.load', function () {
      state.glStyleLoaded = true;
      applyBilingualLabels(map);
      updateGlRouteLine();
    });

    map.on('click', function () {
      closePopup();
    });

    state.glMap = map;
  }

  /* ------------------------------------------------------------------------
     Top-Docked Popup & Shared Cluster Tap / Cycling Logic
     ------------------------------------------------------------------------ */
  function buildExternalMapsUrl(stop) {
    if (stop.mapUrl) return stop.mapUrl;
    const raw = stop.raw || {};
    const q = [raw.nameJp || stop.title || '', stop.subtitle || 'Japan']
      .filter(Boolean)
      .join(' ')
      .trim();
    if (q) {
      return 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(q);
    }
    return 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(stop.lat + ',' + stop.lng);
  }

  function handleClusterTap(clusterId) {
    const cluster = findClusterById(clusterId);
    if (!cluster || !cluster.stops.length) return;

    const popupVisible = dom.popup && !dom.popup.classList.contains('hidden');
    if (popupVisible && state.activeClusterId === clusterId && cluster.stops.length > 1) {
      state.activeMemberIdx = (state.activeMemberIdx + 1) % cluster.stops.length;
    } else {
      state.activeClusterId = clusterId;
      state.activeMemberIdx = 0;
    }

    renderPopup();
    updateActivePinHighlight();

    const activeStop = cluster.stops[state.activeMemberIdx];
    if (activeStop && typeof state.onSelectStop === 'function') {
      state.onSelectStop(activeStop);
    }
  }

  function selectClusterMember(clusterId, memberIdx) {
    const cluster = findClusterById(clusterId);
    if (!cluster || !cluster.stops.length) return;
    const len = cluster.stops.length;
    state.activeClusterId = clusterId;
    state.activeMemberIdx = ((memberIdx % len) + len) % len;
    renderPopup();
    updateActivePinHighlight();

    const activeStop = cluster.stops[state.activeMemberIdx];
    if (activeStop && typeof state.onSelectStop === 'function') {
      state.onSelectStop(activeStop);
    }
  }

  function renderPopup() {
    if (!dom.popup) return;
    const cluster = findClusterById(state.activeClusterId);
    if (!cluster || !cluster.stops.length) {
      closePopup();
      return;
    }

    const idx = Math.min(state.activeMemberIdx, cluster.stops.length - 1);
    const stop = cluster.stops[idx];
    const isMulti = cluster.stops.length > 1;

    let html = '';

    if (isMulti) {
      html += '<div class="mp-switcher">';
      html += '<div class="mp-switcher-tabs" role="tablist" aria-label="Overlapping stops at this location">';
      for (let i = 0; i < cluster.stops.length; i += 1) {
        const s = cluster.stops[i];
        const activeCls = i === idx ? ' active' : '';
        html += '<button type="button" class="mp-tab' + activeCls + '" data-mp-idx="' + i + '" role="tab" aria-selected="' + (i === idx ? 'true' : 'false') + '">#' + escapeHtml(s.num) + '</button>';
      }
      html += '</div>';
      html += '<div class="mp-nav">';
      html += '<button type="button" class="mp-nav-btn" data-mp-step="-1" aria-label="Previous stop at this pin">‹ Prev</button>';
      html += '<button type="button" class="mp-nav-btn" data-mp-step="1" aria-label="Next stop at this pin">Next ›</button>';
      html += '</div>';
      html += '</div>';
    }

    html += '<div class="mp-head">';
    html += '<div>';
    html += '<div class="mp-title">#' + escapeHtml(stop.num) + ' ' + escapeHtml(stop.title) + '</div>';
    const subParts = [];
    if (stop.time) subParts.push(stop.time);
    if (stop.subtitle) subParts.push(stop.subtitle);
    if (subParts.length) {
      html += '<div class="mp-sub">' + escapeHtml(subParts.join(' · ')) + '</div>';
    }
    html += '</div>';
    html += '<button type="button" class="mp-close" data-mp-close="1" aria-label="Close map popup">✕</button>';
    html += '</div>';

    if (stop.notes) {
      const trimmed = stop.notes.length > 180 ? stop.notes.slice(0, 177) + '…' : stop.notes;
      html += '<div class="mp-note">' + escapeHtml(trimmed) + '</div>';
    }

    html += '<div class="mp-actions">';
    html += '<a class="btn btn-soft btn-xs" href="' + escapeHtml(buildExternalMapsUrl(stop)) + '" target="_blank" rel="noopener noreferrer">🗺️ Google Maps</a>';
    if (stop.url) {
      html += '<a class="btn btn-secondary btn-xs" href="' + escapeHtml(stop.url) + '" target="_blank" rel="noopener noreferrer">🔗 Link</a>';
    }
    if (typeof state.onEditStop === 'function') {
      html += '<button type="button" class="btn btn-secondary btn-xs" data-mp-edit="1">✏️ Edit</button>';
    }
    html += '</div>';

    dom.popup.innerHTML = html;
    dom.popup.classList.remove('hidden');

    /* Wire popup controls */
    const closeBtn = dom.popup.querySelector('[data-mp-close]');
    if (closeBtn) {
      closeBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        closePopup();
      });
    }

    dom.popup.querySelectorAll('[data-mp-idx]').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        const targetIdx = Number(btn.getAttribute('data-mp-idx'));
        selectClusterMember(cluster.id, targetIdx);
      });
    });

    dom.popup.querySelectorAll('[data-mp-step]').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        const delta = Number(btn.getAttribute('data-mp-step'));
        selectClusterMember(cluster.id, state.activeMemberIdx + delta);
      });
    });

    const editBtn = dom.popup.querySelector('[data-mp-edit]');
    if (editBtn && typeof state.onEditStop === 'function') {
      editBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        state.onEditStop(stop);
      });
    }
  }

  function closePopup() {
    state.activeClusterId = null;
    state.activeMemberIdx = 0;
    if (dom.popup) {
      dom.popup.classList.add('hidden');
      dom.popup.innerHTML = '';
    }
    updateActivePinHighlight();
  }

  function updateActivePinHighlight() {
    /* MapLibre markers */
    state.glMarkerMap.forEach(function (marker, clId) {
      const el = marker.getElement();
      if (!el) return;
      const isAct = clId === state.activeClusterId;
      const pinEl = el.querySelector('.pin-marker, .pin-cluster-pill');
      if (pinEl) {
        pinEl.classList.toggle('is-active', isAct);
      }
      el.style.zIndex = isAct ? '10' : '1';
    });

    /* SVG markers */
    if (dom.svgHost) {
      dom.svgHost.querySelectorAll('.svg-pin-group').forEach(function (g) {
        const clId = g.getAttribute('data-cluster-id');
        g.classList.toggle('is-active', clId === state.activeClusterId);
      });
    }
  }

  /* ------------------------------------------------------------------------
     MapLibre GL JS Rendering (Route Polyline + Clustered Pin Markers)
     ------------------------------------------------------------------------ */
  function updateGlRouteLine() {
    if (!state.glMap || !state.glStyleLoaded) return;
    const map = state.glMap;

    const coords = state.stops.length >= 2
      ? state.stops.map(function (s) { return [s.lng, s.lat]; })
      : [];

    const geojson = {
      type: 'Feature',
      geometry: {
        type: 'LineString',
        coordinates: coords
      }
    };

    try {
      const existing = map.getSource(ROUTE_SOURCE_ID);
      if (existing) {
        existing.setData(geojson);
        return;
      }
      map.addSource(ROUTE_SOURCE_ID, {
        type: 'geojson',
        data: geojson
      });
      map.addLayer({
        id: ROUTE_LAYER_ID,
        type: 'line',
        source: ROUTE_SOURCE_ID,
        layout: {
          'line-join': 'round',
          'line-cap': 'round'
        },
        paint: {
          'line-color': '#3730A3',
          'line-width': 3,
          'line-opacity': 0.78,
          'line-dasharray': [2, 2]
        }
      });
    } catch (_) {
      /* ignore if style is mid-reload */
    }
  }

  function renderGlLayers() {
    if (!state.glMap || typeof global.maplibregl === 'undefined') return;
    const ml = global.maplibregl;

    state.glMarkerMap.forEach(function (marker) {
      try { marker.remove(); } catch (_) {}
    });
    state.glMarkerMap.clear();

    updateGlRouteLine();

    if (!state.stops.length) return;

    for (let i = 0; i < state.clusters.length; i += 1) {
      const cl = state.clusters[i];
      const isCluster = cl.stops.length > 1;
      const urgentCls = cl.urgent ? ' is-urgent' : '';
      const hotelCls = !isCluster && cl.isHotel ? ' is-hotel' : '';
      const activeCls = cl.id === state.activeClusterId ? ' is-active' : '';

      const wrap = document.createElement('div');
      wrap.className = 'pin-icon-wrap';
      wrap.style.cursor = 'pointer';
      wrap.style.zIndex = cl.id === state.activeClusterId ? '10' : '1';
      wrap.setAttribute('role', 'button');
      wrap.setAttribute('tabindex', '0');
      wrap.title = isCluster
        ? 'Stops ' + cl.label + ' (tap to cycle)'
        : '#' + cl.stops[0].num + ' ' + cl.stops[0].title;

      wrap.innerHTML = isCluster
        ? '<div class="pin-cluster-pill' + urgentCls + activeCls + '">' + escapeHtml(cl.label) + '</div>'
        : '<div class="pin-marker' + urgentCls + hotelCls + activeCls + '">' + escapeHtml(cl.label) + '</div>';

      wrap.addEventListener('click', function (e) {
        e.stopPropagation();
        handleClusterTap(cl.id);
      });

      wrap.addEventListener('dblclick', function (e) {
        e.stopPropagation();
        e.preventDefault();
      });

      wrap.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handleClusterTap(cl.id);
        }
      });

      const marker = new ml.Marker({ element: wrap, anchor: 'center' })
        .setLngLat([cl.lng, cl.lat])
        .addTo(state.glMap);

      state.glMarkerMap.set(cl.id, marker);
    }
  }

  function fitGlBounds() {
    if (!state.glMap || typeof global.maplibregl === 'undefined') return;
    if (!state.stops.length) {
      state.glMap.jumpTo({ center: [139.7671, 35.6812], zoom: 5.5 });
      return;
    }
    if (state.clusters.length === 1) {
      state.glMap.easeTo({
        center: [state.clusters[0].lng, state.clusters[0].lat],
        zoom: 15,
        duration: 450
      });
      return;
    }
    const bounds = new global.maplibregl.LngLatBounds();
    for (let i = 0; i < state.stops.length; i += 1) {
      bounds.extend([state.stops[i].lng, state.stops[i].lat]);
    }
    state.glMap.fitBounds(bounds, {
      padding: { top: 76, right: 36, bottom: 44, left: 36 },
      maxZoom: 16,
      duration: 450
    });
  }

  /* ------------------------------------------------------------------------
     Offline SVG Japan Route Map Rendering + Pan / Zoom
     ------------------------------------------------------------------------ */
  function computeSvgFitBox() {
    if (!state.stops.length) {
      return { x: FULL_JAPAN_BOX.x, y: FULL_JAPAN_BOX.y, w: FULL_JAPAN_BOX.w, h: FULL_JAPAN_BOX.h };
    }

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;

    for (let i = 0; i < state.stops.length; i += 1) {
      const p = project(state.stops[i].lat, state.stops[i].lng);
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }

    const spanX = maxX - minX;
    const spanY = maxY - minY;
    const minSpan = 6; /* keeps city-level stops cleanly separated */
    const rawW = Math.max(spanX, minSpan);
    const rawH = Math.max(spanY, minSpan);
    const padX = rawW * 0.32;
    const padY = rawH * 0.36;

    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    let w = rawW + padX * 2;
    let h = rawH + padY * 2;

    if (dom.svgHost) {
      const rect = dom.svgHost.getBoundingClientRect();
      if (rect.width > 40 && rect.height > 40) {
        const aspect = rect.width / rect.height;
        if (w / h < aspect) {
          w = h * aspect;
        } else {
          h = w / aspect;
        }
      }
    }

    return { x: cx - w / 2, y: cy - h / 2, w: w, h: h };
  }

  function applySvgViewBox() {
    if (!state.svgEl) return;
    const vb = state.svgViewBox;
    state.svgEl.setAttribute(
      'viewBox',
      vb.x.toFixed(3) + ' ' + vb.y.toFixed(3) + ' ' + vb.w.toFixed(3) + ' ' + vb.h.toFixed(3)
    );
    updateSvgDynamicScales();
  }

  /* Keep SVG markers and route strokes crisp at every zoom level */
  function updateSvgDynamicScales() {
    if (!state.svgEl || !dom.svgHost) return;
    const rect = dom.svgHost.getBoundingClientRect();
    const pxWidth = rect.width > 40 ? rect.width : 420;
    const unitsPerPx = state.svgViewBox.w / pxWidth;

    const routeLine = state.svgEl.querySelector('.svg-route-line');
    if (routeLine) {
      routeLine.setAttribute('stroke-width', (unitsPerPx * 2.6).toFixed(4));
      routeLine.setAttribute(
        'stroke-dasharray',
        (unitsPerPx * 6).toFixed(4) + ' ' + (unitsPerPx * 5).toFixed(4)
      );
    }

    state.svgEl.querySelectorAll('.svg-city-label').forEach(function (lbl) {
      lbl.setAttribute('font-size', (unitsPerPx * 10.5).toFixed(4));
      lbl.setAttribute('stroke-width', (unitsPerPx * 3).toFixed(4));
    });

    state.svgEl.querySelectorAll('.svg-pin-group').forEach(function (g) {
      const x = Number(g.getAttribute('data-x'));
      const y = Number(g.getAttribute('data-y'));
      g.setAttribute(
        'transform',
        'translate(' + x.toFixed(4) + ',' + y.toFixed(4) + ') scale(' + unitsPerPx.toFixed(5) + ')'
      );
    });
  }

  function renderSvgMap() {
    if (!dom.svgHost) return;
    const svgNS = 'http://www.w3.org/2000/svg';

    state.svgBaseBox = computeSvgFitBox();
    state.svgViewBox = {
      x: state.svgBaseBox.x,
      y: state.svgBaseBox.y,
      w: state.svgBaseBox.w,
      h: state.svgBaseBox.h
    };

    const parts = [];
    parts.push('<svg xmlns="' + svgNS + '" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Offline Japan route map">');

    /* Landmass polygons */
    parts.push('<g class="svg-land">');
    for (let i = 0; i < JAPAN_SHAPES.length; i += 1) {
      const pts = JAPAN_SHAPES[i]
        .map(function (pt) {
          const p = project(pt[0], pt[1]);
          return p.x.toFixed(2) + ',' + p.y.toFixed(2);
        })
        .join(' ');
      parts.push(
        '<polygon points="' + pts + '" fill="#FFFFFF" stroke="#94A3B8" stroke-width="0.9" vector-effect="non-scaling-stroke" />'
      );
    }
    parts.push('</g>');

    /* City reference labels */
    parts.push('<g class="svg-cities">');
    for (let i = 0; i < JAPAN_CITIES.length; i += 1) {
      const c = JAPAN_CITIES[i];
      const p = project(c.lat, c.lng);
      parts.push(
        '<text class="svg-city-label" x="' + p.x.toFixed(3) + '" y="' + p.y.toFixed(3) + '" text-anchor="middle">' +
          escapeHtml(c.name) +
        '</text>'
      );
    }
    parts.push('</g>');

    /* Route polyline */
    if (state.stops.length >= 2) {
      const linePts = state.stops
        .map(function (s) {
          const p = project(s.lat, s.lng);
          return p.x.toFixed(3) + ',' + p.y.toFixed(3);
        })
        .join(' ');
      parts.push('<polyline class="svg-route-line" points="' + linePts + '" />');
    }

    /* Cluster / Stop pins rendered in screen-pixel units via dynamic scale transform */
    parts.push('<g class="svg-pins">');
    for (let i = 0; i < state.clusters.length; i += 1) {
      const cl = state.clusters[i];
      const p = project(cl.lat, cl.lng);
      const isCluster = cl.stops.length > 1;
      const cls = 'svg-pin-group' +
        (isCluster ? ' is-cluster' : '') +
        (cl.urgent ? ' is-urgent' : '') +
        (cl.id === state.activeClusterId ? ' is-active' : '');

      parts.push(
        '<g class="' + cls + '" data-cluster-id="' + escapeHtml(cl.id) + '" data-x="' + p.x.toFixed(4) + '" data-y="' + p.y.toFixed(4) + '" tabindex="0" role="button" aria-label="Stop ' + escapeHtml(cl.label) + '">'
      );

      if (isCluster) {
        const w = Math.max(44, cl.label.length * 8.5 + 18);
        const h = 28;
        parts.push(
          '<rect class="svg-pin-shape" x="' + (-w / 2).toFixed(1) + '" y="' + (-h / 2).toFixed(1) + '" width="' + w.toFixed(1) + '" height="' + h + '" rx="14" ry="14" />'
        );
      } else {
        parts.push('<circle class="svg-pin-shape" cx="0" cy="0" r="14" />');
      }

      parts.push('<text class="svg-pin-text" x="0" y="0.5">' + escapeHtml(cl.label) + '</text>');
      parts.push('</g>');
    }
    parts.push('</g>');
    parts.push('</svg>');

    dom.svgHost.innerHTML = parts.join('');
    state.svgEl = dom.svgHost.querySelector('svg');

    /* Bind pin click & keyboard handlers */
    dom.svgHost.querySelectorAll('.svg-pin-group').forEach(function (g) {
      const clId = g.getAttribute('data-cluster-id');
      g.addEventListener('click', function (e) {
        e.stopPropagation();
        if (state.dragMoved) return;
        handleClusterTap(clId);
      });
      g.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handleClusterTap(clId);
        }
      });
    });

    applySvgViewBox();
  }

  function zoomSvg(factor) {
    if (!state.svgEl) return;
    const vb = state.svgViewBox;
    const nextW = vb.w * factor;
    const nextH = vb.h * factor;
    if (nextW < 0.05 || nextW > FULL_JAPAN_BOX.w * 2.5) return;

    const cx = vb.x + vb.w / 2;
    const cy = vb.y + vb.h / 2;
    state.svgViewBox = {
      x: cx - nextW / 2,
      y: cy - nextH / 2,
      w: nextW,
      h: nextH
    };
    applySvgViewBox();
  }

  function resetSvgZoom() {
    state.svgBaseBox = computeSvgFitBox();
    state.svgViewBox = {
      x: state.svgBaseBox.x,
      y: state.svgBaseBox.y,
      w: state.svgBaseBox.w,
      h: state.svgBaseBox.h
    };
    applySvgViewBox();
  }

  function bindSvgPanZoom() {
    if (!dom.svgHost) return;

    dom.svgHost.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if (e.target && e.target.closest && e.target.closest('.svg-pin-group')) return;

      state.isDragging = true;
      state.dragMoved = false;
      state.dragStartX = e.clientX;
      state.dragStartY = e.clientY;
      state.dragStartBox = {
        x: state.svgViewBox.x,
        y: state.svgViewBox.y,
        w: state.svgViewBox.w,
        h: state.svgViewBox.h
      };
      if (dom.svgHost.setPointerCapture) {
        try { dom.svgHost.setPointerCapture(e.pointerId); } catch (_) {}
      }
    });

    dom.svgHost.addEventListener('pointermove', function (e) {
      if (!state.isDragging || !state.dragStartBox) return;
      const dxPx = e.clientX - state.dragStartX;
      const dyPx = e.clientY - state.dragStartY;
      if (Math.hypot(dxPx, dyPx) > 4) {
        state.dragMoved = true;
      }

      const rect = dom.svgHost.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const scaleX = state.dragStartBox.w / rect.width;
      const scaleY = state.dragStartBox.h / rect.height;
      state.svgViewBox.x = state.dragStartBox.x - dxPx * scaleX;
      state.svgViewBox.y = state.dragStartBox.y - dyPx * scaleY;
      applySvgViewBox();
    });

    function endDrag() {
      state.isDragging = false;
      state.dragStartBox = null;
      setTimeout(function () {
        state.dragMoved = false;
      }, 30);
    }

    dom.svgHost.addEventListener('pointerup', endDrag);
    dom.svgHost.addEventListener('pointercancel', endDrag);

    dom.svgHost.addEventListener('click', function () {
      if (!state.dragMoved) {
        closePopup();
      }
    });

    dom.svgHost.addEventListener(
      'wheel',
      function (e) {
        e.preventDefault();
        const factor = e.deltaY > 0 ? 1.2 : 0.82;
        zoomSvg(factor);
      },
      { passive: false }
    );
  }

  /* ------------------------------------------------------------------------
     Public API
     ------------------------------------------------------------------------ */
  function renderStops(rawStops, options) {
    const opts = options || {};
    state.stops = normalizeStops(rawStops);
    state.clusters = buildClusters(state.stops);
    state.title = opts.title || '';

    if (typeof opts.onSelectStop === 'function') {
      state.onSelectStop = opts.onSelectStop;
    }
    if (typeof opts.onEditStop === 'function') {
      state.onEditStop = opts.onEditStop;
    }

    closePopup();

    if (dom.emptyEl) {
      dom.emptyEl.classList.toggle('hidden', state.stops.length > 0);
    }

    if (dom.legendEl) {
      const groupedCount = state.clusters.filter(function (c) { return c.stops.length > 1; }).length;
      if (!state.stops.length) {
        dom.legendEl.textContent = 'No mapped stops for this view';
      } else if (groupedCount > 0) {
        dom.legendEl.textContent =
          state.stops.length + ' stops · Tap pill pins to cycle overlapping stops';
      } else {
        dom.legendEl.textContent =
          state.stops.length + ' mapped stop' + (state.stops.length === 1 ? '' : 's') + ' · Tap any pin';
      }
    }

    renderSvgMap();
    if (state.glState === 'ready' && state.glMap) {
      renderGlLayers();
      fitGlBounds();
    }
  }

  function focusStop(stopIdOrIndex) {
    const match = findClusterForStop(stopIdOrIndex);
    if (!match) return false;

    state.activeClusterId = match.cluster.id;
    state.activeMemberIdx = match.memberIdx;
    renderPopup();
    updateActivePinHighlight();

    if (state.activeMode === 'leaflet' && state.glState === 'ready' && state.glMap) {
      const targetZoom = Math.max(state.glMap.getZoom(), 15);
      state.glMap.easeTo({
        center: [match.cluster.lng, match.cluster.lat],
        zoom: targetZoom,
        duration: 450
      });
    } else if (state.svgEl) {
      const p = project(match.cluster.lat, match.cluster.lng);
      state.svgViewBox.x = p.x - state.svgViewBox.w / 2;
      state.svgViewBox.y = p.y - state.svgViewBox.h / 2;
      applySvgViewBox();
    }
    return true;
  }

  function showPoint(point) {
    if (!point) return false;
    const normalized = normalizeStops([point]);
    if (!normalized.length) return false;
    renderStops([point], { title: normalized[0].title });
    focusStop(normalized[0].id);
    return true;
  }

  function fitRoute() {
    if (state.activeMode === 'leaflet' && state.glState === 'ready' && state.glMap) {
      fitGlBounds();
    } else {
      resetSvgZoom();
    }
  }

  function invalidateSize() {
    if (state.glState === 'ready' && state.glMap) {
      state.glMap.resize();
    }
    if (state.svgEl) {
      updateSvgDynamicScales();
    }
  }

  async function setMode(mode) {
    if (mode === 'svg') {
      state.activeMode = 'svg';
      syncToolbarUI();
      updateSvgDynamicScales();
      return 'svg';
    }
    if (mode === 'leaflet' || mode === 'street') {
      const ok = await ensureMapLibreLoaded();
      if (ok) {
        state.activeMode = 'leaflet';
        syncToolbarUI();
        setTimeout(function () {
          invalidateSize();
          renderGlLayers();
          fitGlBounds();
        }, 40);
        return 'leaflet';
      }
      return 'svg';
    }
    return state.activeMode;
  }

  function toggleMode() {
    if (state.activeMode === 'leaflet' && state.glState === 'ready') {
      return setMode('svg');
    }
    return setMode('leaflet');
  }

  function init(options) {
    const opts = options || {};
    if (typeof opts.onSelectStop === 'function') state.onSelectStop = opts.onSelectStop;
    if (typeof opts.onEditStop === 'function') state.onEditStop = opts.onEditStop;

    dom = {
      modeBtn: qs('mapModeToggleBtn'),
      statusEl: qs('mapStatus'),
      fitBtn: qs('mapFitBtn'),
      leafletHost: qs('mapLeafletHost'),
      svgHost: qs('mapSvgHost'),
      svgControls: document.querySelector('.map-svg-controls'),
      zoomInBtn: qs('svgZoomInBtn'),
      zoomOutBtn: qs('svgZoomOutBtn'),
      resetBtn: qs('svgResetBtn'),
      legendEl: qs('mapLegend'),
      popup: qs('mapPopup'),
      emptyEl: qs('mapEmpty')
    };

    if (!state.initialized) {
      state.initialized = true;

      bindSvgPanZoom();

      if (dom.modeBtn) {
        dom.modeBtn.addEventListener('click', function () {
          toggleMode();
        });
      }
      if (dom.fitBtn) {
        dom.fitBtn.addEventListener('click', function () {
          fitRoute();
        });
      }
      if (dom.zoomInBtn) {
        dom.zoomInBtn.addEventListener('click', function () {
          zoomSvg(0.75);
        });
      }
      if (dom.zoomOutBtn) {
        dom.zoomOutBtn.addEventListener('click', function () {
          zoomSvg(1.33);
        });
      }
      if (dom.resetBtn) {
        dom.resetBtn.addEventListener('click', function () {
          resetSvgZoom();
        });
      }

      window.addEventListener('online', function () {
        if (state.glState !== 'ready') {
          ensureMapLibreLoaded();
        } else {
          state.activeMode = 'leaflet';
          syncToolbarUI();
          setTimeout(function () {
            invalidateSize();
          }, 60);
        }
      });

      window.addEventListener('offline', function () {
        if (state.activeMode === 'leaflet') {
          state.activeMode = 'svg';
        }
        syncToolbarUI();
      });

      window.addEventListener('resize', function () {
        invalidateSize();
      });
    }

    /* Render Offline SVG immediately so map is usable right away, then upgrade to MapLibre when online */
    renderSvgMap();
    syncToolbarUI();

    if (navigator.onLine) {
      ensureMapLibreLoaded();
    }
  }

  global.TripMap = {
    init: init,
    renderStops: renderStops,
    focusStop: focusStop,
    showPoint: showPoint,
    fitRoute: fitRoute,
    invalidateSize: invalidateSize,
    setMode: setMode,
    toggleMode: toggleMode,
    closePopup: closePopup,
    getMode: function () { return state.activeMode; },
    isLeafletReady: function () { return state.glState === 'ready' && Boolean(state.glMap); }
  };
})(window);
