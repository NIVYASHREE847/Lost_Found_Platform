/**
 * Inocreal map layer.
 *
 * One API, two providers:
 *
 *   google — the Google Maps JavaScript API, used whenever the server reports
 *            a browser key at /api/config.
 *   osm    — Leaflet over OpenStreetMap tiles, served from /vendor/leaflet so
 *            it works with nothing configured and with no CDN reachable.
 *
 * Why this exists: the map used to be Leaflet loaded from unpkg.com. When that
 * request was slow, blocked or rate-limited, `L` stayed undefined, every map
 * call returned early, and the page showed an empty bordered box with no
 * explanation. Now the provider is chosen at runtime, every failure path falls
 * back rather than stopping, and the caller is told what happened.
 *
 * Callers never touch google.maps or L directly — see the handle returned by
 * create() at the bottom of this file.
 */
(() => {
  'use strict';

  const OSM_TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
  const OSM_ATTR =
    '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
  const LEAFLET_BASE = 'vendor/leaflet/';
  // Where a map opens when the server cannot tell the visitor's region: India,
  // close enough for place names to show. A view of the whole world has none.
  const DEFAULT_CENTER = { lat: 21, lng: 79 };
  const REGION_ZOOM = 5;
  const LOAD_TIMEOUT = 12000;
  const CONFIG_TIMEOUT = 5000;
  const TILES_QUIET_TRIES = 3; // before the map says that something is missing

  /* ------------------------------------------------------------- 1. theme */

  const isDark = () => {
    const explicit = document.documentElement.getAttribute('data-theme');
    if (explicit === 'dark') return true;
    if (explicit === 'light') return false;
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  };

  // Google has no dark base map without a cloud-configured map ID, so the
  // palette is supplied inline. Tuned to the same tokens as the rest of the
  // UI rather than Google's own sample, which is bluer than this design.
  const GOOGLE_DARK = [
    { elementType: 'geometry', stylers: [{ color: '#1c1c19' }] },
    { elementType: 'labels.text.fill', stylers: [{ color: '#b2ada2' }] },
    { elementType: 'labels.text.stroke', stylers: [{ color: '#12120f' }] },
    { featureType: 'administrative', elementType: 'geometry', stylers: [{ color: '#45443e' }] },
    { featureType: 'poi', elementType: 'labels.text.fill', stylers: [{ color: '#98938a' }] },
    { featureType: 'poi.park', elementType: 'geometry', stylers: [{ color: '#17322f' }] },
    { featureType: 'road', elementType: 'geometry', stylers: [{ color: '#302f2b' }] },
    { featureType: 'road', elementType: 'labels.text.fill', stylers: [{ color: '#98938a' }] },
    { featureType: 'road.highway', elementType: 'geometry', stylers: [{ color: '#45443e' }] },
    { featureType: 'transit', elementType: 'geometry', stylers: [{ color: '#232320' }] },
    { featureType: 'water', elementType: 'geometry', stylers: [{ color: '#0f1f1e' }] },
    { featureType: 'water', elementType: 'labels.text.fill', stylers: [{ color: '#4ecdc4' }] }
  ];

  /* A pixel pin, in the colours of the LOST and FOUND tags and with their first
     letter, as colour alone does not tell everyone which is which. */
  const PINS = {
    LOST: ['#cc2f3d', 'M9 5h3v8h5v3H9z'],
    FOUND: ['#1b7549', 'M9 5h8v3h-5v2h4v3h-4v3H9z'],
    PICKED: ['#3b42b8', 'M10 7h6v7h-6z']
  };
  const ME_COLOUR = '#2f7bff';
  const ME_LABEL = 'You are here';
  const PIN_WIDTH = 26;
  const PIN_HEIGHT = 34;

  function pinImage(kind) {
    const [colour, mark] = PINS[kind] || PINS.PICKED;
    return (
      'data:image/svg+xml,' +
      encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="26" height="34" shape-rendering="crispEdges">' +
          '<path fill="#2a1f45" d="M4 0h18v2h2v2h2v14h-2v4h-4v4h-3v5h-2v3h-4v-3H9v-5H6v-4H2v-4H0V4h2V2h2z"/>' +
          `<path fill="${colour}" d="M4 2h18v2h2v14h-2v2h-4v4h-3v5h-4v-5H8v-4H4v-2H2V4h2z"/>` +
          `<path fill="#fff" d="${mark}"/></svg>`
      )
    );
  }

  const leafletIcon = (kind) =>
    L.icon({
      iconUrl: pinImage(kind),
      iconSize: [PIN_WIDTH, PIN_HEIGHT],
      iconAnchor: [PIN_WIDTH / 2, PIN_HEIGHT],
      popupAnchor: [0, -PIN_HEIGHT]
    });

  const googleIcon = (kind) => ({
    url: pinImage(kind),
    scaledSize: new google.maps.Size(PIN_WIDTH, PIN_HEIGHT),
    anchor: new google.maps.Point(PIN_WIDTH / 2, PIN_HEIGHT)
  });

  /* ------------------------------------------------------ 2. asset loading */

  const injected = new Map();

  // A failed download is forgotten, so that the next attempt asks again.
  // Remembering it left the map broken until the page was reloaded. A slow one
  // is kept: the next attempt then waits for the rest of it.
  function loadScript(src) {
    if (injected.has(src)) return injected.get(src);
    const p = new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = src;
      el.async = true;
      el.onload = () => resolve();
      el.onerror = () => {
        injected.delete(src);
        el.remove();
        reject(new Error('Could not load ' + src));
      };
      document.head.appendChild(el);
    });
    injected.set(src, p);
    return p;
  }

  function loadStyle(href) {
    if (injected.has(href)) return injected.get(href);
    const p = new Promise((resolve, reject) => {
      const el = document.createElement('link');
      el.rel = 'stylesheet';
      el.href = href;
      el.onload = () => resolve();
      el.onerror = () => {
        injected.delete(href);
        el.remove();
        reject(new Error('Could not load ' + href));
      };
      document.head.appendChild(el);
    });
    injected.set(href, p);
    return p;
  }

  const withTimeout = (promise, ms, label) =>
    Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(label + ' timed out')), ms))
    ]);

  /* --------------------------------------------------------- 3. providers */

  let googleFailed = false;
  const rebuilders = new Set();

  /**
   * Google calls this global when the key is rejected — wrong key, wrong
   * referrer, billing not enabled. Without it the page shows a grey rectangle
   * and a console warning most people never open, so every live map is rebuilt
   * on OpenStreetMap instead.
   */
  window.gm_authFailure = () => {
    googleFailed = true;
    provider = 'osm';
    rebuilders.forEach((rebuild) => rebuild('Google Maps rejected this site key.'));
  };

  async function loadGoogle(key) {
    const callback = '__inocrealGoogleMapsReady';
    const ready = new Promise((resolve) => {
      window[callback] = resolve;
    });
    const url =
      'https://maps.googleapis.com/maps/api/js?key=' +
      encodeURIComponent(key) +
      '&v=weekly&loading=async&callback=' +
      callback;

    await withTimeout(loadScript(url), LOAD_TIMEOUT, 'Google Maps');
    await withTimeout(ready, LOAD_TIMEOUT, 'Google Maps');
    if (googleFailed || !window.google || !window.google.maps) {
      throw new Error('Google Maps unavailable');
    }
  }

  async function loadLeaflet() {
    // Without its stylesheet the pictures of the map lie all over the page, so
    // that counts as failed too.
    const parts = [loadStyle(LEAFLET_BASE + 'leaflet.css')];
    if (!window.L) parts.push(loadScript(LEAFLET_BASE + 'leaflet.js'));
    await withTimeout(Promise.all(parts), LOAD_TIMEOUT, 'Leaflet');
    if (!window.L) throw new Error('Leaflet unavailable');
  }

  /* ------------------------------------------------------------ 4. config */

  let provider = null;
  let bootstrap = null;
  let region = DEFAULT_CENTER;

  async function readConfig() {
    try {
      const response = await fetch('/api/config', { signal: AbortSignal.timeout(CONFIG_TIMEOUT) });
      if (!response.ok) return {};
      return await response.json();
    } catch {
      // Offline, or the API is down. Leaflet is local, so a map is still
      // possible — just not the Google one.
      return {};
    }
  }

  function init() {
    if (bootstrap) return bootstrap;

    bootstrap = (async () => {
      const config = await readConfig();
      const key = typeof config.maps_api_key === 'string' ? config.maps_api_key.trim() : '';
      if (config.maps_region) region = config.maps_region;

      if (key) {
        try {
          await loadGoogle(key);
          provider = 'google';
          return provider;
        } catch (err) {
          console.warn('Falling back to OpenStreetMap:', err.message);
        }
      }

      await loadLeaflet();
      provider = 'osm';
      return provider;
    })().catch((err) => {
      bootstrap = null;
      throw err;
    });

    return bootstrap;
  }

  /* ------------------------------------------------- 5. the Google handle */

  function googleMap(el) {
    const map = new google.maps.Map(el, {
      center: region,
      zoom: REGION_ZOOM,
      mapTypeControl: false,
      streetViewControl: false,
      fullscreenControl: false,
      // Without this a one-finger drag on a phone pans the map instead of
      // scrolling the page, which traps the reader inside it.
      gestureHandling: 'cooperative',
      clickableIcons: false,
      styles: isDark() ? GOOGLE_DARK : []
    });

    const info = new google.maps.InfoWindow();
    let markers = [];
    let pin = null;
    let me = null;

    const position = (lat, lng) => ({ lat: Number(lat), lng: Number(lng) });

    return {
      provider: 'google',
      raw: map,

      onClick(handler) {
        map.addListener('click', (e) => handler(e.latLng.lat(), e.latLng.lng()));
      },

      setView(lat, lng, zoom) {
        map.setCenter(position(lat, lng));
        if (zoom) map.setZoom(zoom);
      },

      zoom: () => map.getZoom(),

      showMe(lat, lng, accuracy) {
        const at = position(lat, lng);
        if (!me) {
          me = {
            circle: new google.maps.Circle({
              map,
              clickable: false,
              fillColor: ME_COLOUR,
              fillOpacity: 0.15,
              strokeColor: ME_COLOUR,
              strokeWeight: 1
            }),
            dot: new google.maps.Marker({
              map,
              title: ME_LABEL,
              icon: {
                path: google.maps.SymbolPath.CIRCLE,
                scale: 8,
                fillColor: ME_COLOUR,
                fillOpacity: 1,
                strokeColor: '#fff',
                strokeWeight: 3
              }
            })
          };
        }
        me.circle.setCenter(at);
        me.circle.setRadius(accuracy);
        me.dot.setPosition(at);
      },

      hideMe() {
        if (!me) return;
        me.circle.setMap(null);
        me.dot.setMap(null);
        me = null;
      },

      setPin(lat, lng) {
        const at = position(lat, lng);
        if (pin) pin.setPosition(at);
        else pin = new google.maps.Marker({ position: at, map, icon: googleIcon('PICKED') });
      },

      clearPin() {
        if (!pin) return;
        pin.setMap(null);
        pin = null;
      },

      setMarkers(items, popupFor) {
        const open = info.get('itemId');
        markers.forEach((m) => m.setMap(null));
        markers = [];
        info.close();
        info.set('itemId', null);

        items.forEach((item) => {
          const marker = new google.maps.Marker({
            position: position(item.latitude, item.longitude),
            map,
            icon: googleIcon(item.type),
            title: item.item_name
          });
          const show = () => {
            // A Node, not a string: item fields are written by strangers and
            // must never be parsed as HTML.
            info.setContent(popupFor(item));
            info.open({ anchor: marker, map });
            info.set('itemId', item.id);
          };
          marker.addListener('click', show);
          markers.push(marker);
          if (item.id === open) show();
        });
      },

      fitMarkers() {
        if (!markers.length) return;
        if (markers.length === 1) {
          map.setCenter(markers[0].getPosition());
          map.setZoom(15);
          return;
        }
        const bounds = new google.maps.LatLngBounds();
        markers.forEach((m) => bounds.extend(m.getPosition()));
        map.fitBounds(bounds, 48);
      },

      refresh() {
        const center = map.getCenter();
        google.maps.event.trigger(map, 'resize');
        if (center) map.setCenter(center);
      },

      applyTheme() {
        map.setOptions({ styles: isDark() ? GOOGLE_DARK : [] });
      },

      destroy() {
        markers.forEach((m) => m.setMap(null));
        markers = [];
        if (pin) pin.setMap(null);
        pin = null;
        this.hideMe();
        info.close();
        el.replaceChildren();
      }
    };
  }

  /* ------------------------------------------------ 6. the Leaflet handle */

  /**
   * Asks again for map pictures that did not arrive, and says so when they
   * still do not. Leaflet itself leaves a hole, so on a weak connection the map
   * was an empty box.
   */
  function watchTiles(layer, el) {
    const note = document.createElement('p');
    note.className = 'map-note';
    note.setAttribute('role', 'status');
    el.append(note);
    const tries = new WeakMap(); // by picture
    const missing = new Set();

    const sayMissing = () => {
      note.textContent = missing.size
        ? 'Some of the map is missing. Trying again. Please check your internet connection.'
        : '';
    };

    layer.on('tileerror', ({ tile }) => {
      const count = (tries.get(tile) || 0) + 1;
      tries.set(tile, count);
      if (count > TILES_QUIET_TRIES) {
        missing.add(tile);
        sayMissing();
      }
      // Without end, as nothing tells the page when a phone hotspot has internet
      // again: to the browser it was connected all along.
      setTimeout(
        () => {
          // Leaflet takes a picture out of the page when it is no longer needed.
          const { src } = tile;
          if (tile.isConnected) tile.src = src;
        },
        Math.min(1500 * count, 15000)
      );
    });
    layer.on('tileload tileunload tileabort', ({ tile }) => {
      if (missing.delete(tile)) sayMissing();
    });
  }

  function leafletMap(el) {
    const map = L.map(el, { scrollWheelZoom: false }).setView(
      [region.lat, region.lng],
      REGION_ZOOM
    );
    // The wheel scrolls the page until the visitor clicks into the map.
    map.on('click', () => map.scrollWheelZoom.enable());
    map.on('mouseout', () => map.scrollWheelZoom.disable());

    // OpenStreetMap serves an "Access blocked" picture to pages that do not say
    // who they are, and our own header is no-referrer. This sends the origin
    // only, never the path, and only with the tiles.
    const tiles = L.tileLayer(OSM_TILES, {
      attribution: OSM_ATTR,
      maxZoom: 19,
      referrerPolicy: 'origin'
    }).addTo(map);
    watchTiles(tiles, el);

    let markers = new Map(); // by item id
    let pin = null;
    let me = null;

    return {
      provider: 'osm',
      raw: map,

      onClick(handler) {
        map.on('click', (e) => handler(e.latlng.lat, e.latlng.lng));
      },

      setView(lat, lng, zoom) {
        map.setView([Number(lat), Number(lng)], zoom || map.getZoom());
      },

      zoom: () => map.getZoom(),

      showMe(lat, lng, accuracy) {
        const at = L.latLng(lat, lng);
        if (!me) {
          const circle = L.circle(at, { color: ME_COLOUR, weight: 1, interactive: false });
          const dot = L.circleMarker(at, {
            radius: 8,
            color: '#fff',
            weight: 3,
            fillColor: ME_COLOUR,
            fillOpacity: 1
          }).bindTooltip(ME_LABEL);
          me = { circle, dot, layer: L.layerGroup([circle, dot]).addTo(map) };
        }
        me.circle.setLatLng(at).setRadius(accuracy);
        me.dot.setLatLng(at);
      },

      hideMe() {
        if (me) me.layer.remove();
        me = null;
      },

      setPin(lat, lng) {
        const at = L.latLng(Number(lat), Number(lng));
        if (pin) pin.setLatLng(at);
        else pin = L.marker(at, { icon: leafletIcon('PICKED') }).addTo(map);
      },

      clearPin() {
        if (!pin) return;
        map.removeLayer(pin);
        pin = null;
      },

      // Reports never change, so a marker already there is left alone. That
      // keeps its popup open when the board is loaded again.
      setMarkers(items, popupFor) {
        const before = markers;
        markers = new Map();
        items.forEach((item) => {
          const marker =
            before.get(item.id) ||
            L.marker([Number(item.latitude), Number(item.longitude)], {
              icon: leafletIcon(item.type),
              alt: item.item_name
            })
              .addTo(map)
              .bindPopup(popupFor(item));
          before.delete(item.id);
          markers.set(item.id, marker);
        });
        before.forEach((marker) => marker.remove());
      },

      fitMarkers() {
        if (!markers.size) return;
        const places = [...markers.values()].map((marker) => marker.getLatLng());
        map.fitBounds(L.latLngBounds(places), { padding: [40, 40], maxZoom: 16 });
      },

      refresh() {
        map.invalidateSize();
      },

      applyTheme() {
        /* Leaflet's dark treatment is a CSS filter on the tile pane. */
      },

      destroy() {
        map.remove();
        markers.clear();
        pin = null;
        me = null;
      }
    };
  }

  /* ----------------------------------------------------------- 7. the API */

  const handles = new Set();

  /**
   * Create a map inside `el`.
   *
   * Resolves to a handle, or rejects only when no provider at all could be
   * brought up. `onFallback` is called if the map had to be rebuilt on
   * OpenStreetMap after Google refused the key, so the caller can say so.
   */
  async function create(el, options = {}) {
    await init();

    const build = () => (provider === 'google' ? googleMap(el) : leafletMap(el));

    const handle = { current: build() };
    const api = {
      get provider() {
        return handle.current.provider;
      },
      get raw() {
        return handle.current.raw;
      }
    };

    // Every method forwards to whichever provider is live, so a rebuild after
    // an auth failure is invisible to the caller's stored reference.
    [
      'onClick',
      'setView',
      'zoom',
      'showMe',
      'hideMe',
      'setPin',
      'clearPin',
      'setMarkers',
      'fitMarkers',
      'refresh',
      'applyTheme'
    ].forEach((name) => {
      api[name] = (...args) => handle.current[name](...args);
    });

    // Replayed onto the replacement map, since listeners and pins registered
    // against the dead Google instance would otherwise be lost.
    const clickHandlers = [];
    let lastPin = null;

    const forwardClick = api.onClick;
    api.onClick = (fn) => {
      clickHandlers.push(fn);
      forwardClick(fn);
    };

    const forwardSetPin = api.setPin;
    api.setPin = (lat, lng) => {
      lastPin = [lat, lng];
      forwardSetPin(lat, lng);
    };

    const forwardClearPin = api.clearPin;
    api.clearPin = () => {
      lastPin = null;
      forwardClearPin();
    };

    if (options.rebuildable !== false) {
      rebuilders.add((reason) => {
        try {
          handle.current.destroy();
        } catch {
          /* the dead instance is being thrown away anyway */
        }
        loadLeaflet()
          .then(() => {
            provider = 'osm';
            handle.current = leafletMap(el);
            clickHandlers.forEach((fn) => handle.current.onClick(fn));
            if (lastPin) handle.current.setPin(lastPin[0], lastPin[1]);
            if (typeof options.onFallback === 'function') options.onFallback(reason);
          })
          .catch((err) => console.error('No map provider available:', err));
      });
    }

    handles.add(api);
    return api;
  }

  // One listener for the whole page: the theme toggle writes data-theme on
  // <html>, and each live map restyles itself.
  new MutationObserver(() => handles.forEach((h) => h.applyTheme())).observe(
    document.documentElement,
    { attributes: true, attributeFilter: ['data-theme'] }
  );
  window
    .matchMedia('(prefers-color-scheme: dark)')
    .addEventListener('change', () => handles.forEach((h) => h.applyTheme()));

  window.InocrealMap = {
    create,
    ready: init,
    get provider() {
      return provider;
    }
  };
})();
