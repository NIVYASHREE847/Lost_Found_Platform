/**
 * Inocreal front end.
 *
 * Two rules hold throughout:
 *   1. No innerHTML with server data. Every item field is written by a
 *      stranger, so nodes are built with createElement/textContent.
 *   2. No contact details ever reach this file. The feed does not carry them;
 *      claims go through the server relay.
 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const svg = (name) => {
    const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    el.setAttribute('class', 'icon');
    el.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `#${name}`);
    el.appendChild(use);
    return el;
  };

  // Pixel pictures, sounds and confetti. The page works without them, so every
  // call allows for game.js not having loaded.
  const game = window.InocrealGame;

  const prefersReducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /**
   * Reveal-on-scroll. The .reveal class is applied here rather than in the
   * markup so that with JavaScript disabled, or without IntersectionObserver,
   * the content is simply visible instead of stuck at opacity 0.
   */
  const revealObserver =
    'IntersectionObserver' in window && !prefersReducedMotion()
      ? new IntersectionObserver(
          (entries, obs) => {
            entries.forEach((entry) => {
              if (!entry.isIntersecting) return;
              entry.target.classList.add('is-visible');
              obs.unobserve(entry.target); // one-shot: never animate on the way back up
            });
          },
          { rootMargin: '0px 0px -8% 0px', threshold: 0.05 }
        )
      : null;

  function reveal(el) {
    if (!revealObserver || !el) return;
    el.classList.add('reveal');
    revealObserver.observe(el);
  }

  /* ------------------------------------------------------------- 1. theme */

  const themeToggle = $('theme-toggle');
  const root = document.documentElement;

  const systemPrefersDark = () => window.matchMedia('(prefers-color-scheme: dark)').matches;
  const activeTheme = () =>
    root.getAttribute('data-theme') || (systemPrefersDark() ? 'dark' : 'light');

  let themeTransitionTimer;

  themeToggle.addEventListener('click', () => {
    const next = activeTheme() === 'dark' ? 'light' : 'dark';

    // Colour transitions are enabled only for the duration of the swap. Left
    // on permanently they would fade in the first paint and interfere with
    // every hover state afterwards.
    if (!prefersReducedMotion()) {
      root.classList.add('theme-transition');
      clearTimeout(themeTransitionTimer);
      themeTransitionTimer = setTimeout(() => root.classList.remove('theme-transition'), 360);
    }

    root.setAttribute('data-theme', next);
    // Both: which of the two applies depends on the system setting.
    document
      .querySelectorAll('meta[name="theme-color"]')
      .forEach((meta) => meta.setAttribute('content', next === 'dark' ? '#141931' : '#dcebc3'));

    try {
      localStorage.setItem('inocreal-theme', next);
    } catch {
      /* private mode: the choice just will not persist */
    }
  });

  $('year').textContent = new Date().getFullYear();

  /* ------------------------------------------------------------ 2. toasts */

  const toasts = $('toasts');

  function toast(message, kind = 'info') {
    const el = document.createElement('div');
    el.className = `toast toast--${kind}`;
    const icon = kind === 'error' ? svg('i-alert') : (game?.sprite('coin') ?? svg('i-check'));
    el.append(icon, document.createTextNode(message));
    toasts.appendChild(el);
    if (kind === 'error') game?.play('error');

    const remove = () => {
      el.classList.add('is-leaving');
      el.addEventListener('animationend', () => el.remove(), { once: true });
    };
    setTimeout(remove, 5000);
    el.addEventListener('click', remove);
  }

  /* ----------------------------------------------------- 3. field helpers */

  const fieldOf = (input) => input.closest('.field');

  function markInvalid(input, message) {
    const field = fieldOf(input);
    if (!field) return;
    field.classList.add('is-invalid');
    input.setAttribute('aria-invalid', 'true');
    if (message) {
      const slot = field.querySelector('.error-message');
      if (slot) slot.textContent = message;
    }
  }

  function clearInvalid(input) {
    const field = fieldOf(input);
    if (!field) return;
    field.classList.remove('is-invalid');
    input.removeAttribute('aria-invalid');
  }

  const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i; // as lib/validate.js
  const PHONE_RE = /^\+?[\d\s().-]{7,20}$/;
  const isContact = (v) => EMAIL_RE.test(v) || PHONE_RE.test(v);

  function setStatus(el, text, kind) {
    el.textContent = text;
    el.className = 'form-status' + (kind ? ` is-${kind}` : '');
  }

  /* ---------------------------------------------------- requests + retries */

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /** A v4 UUID. randomUUID() is missing on plain http, such as a LAN address. */
  function newRequestKey() {
    if (crypto.randomUUID) return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  }

  /**
   * fetch() with a timeout, which it lacks, and one automatic retry when the
   * connection drops or the server is unavailable. Repeating a POST is safe
   * only because each one carries a request_key, or a challenge if it asks for a
   * code: the server recognises the second copy and returns the first result. A POST the server has answered
   * with a refusal is left to the visitor, as each one uses up some of the few
   * they are allowed.
   */
  async function request(url, options = {}, timeoutMs = 35000) {
    const retryOn = options.method === 'POST' ? [504] : [502, 503, 504];
    for (let attempt = 1; ; attempt += 1) {
      const last = attempt === 2;
      try {
        const response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
        if (last || !retryOn.includes(response.status)) return response;
      } catch (err) {
        // Waiting through a second full timeout helps nobody.
        if (last || err.name === 'TimeoutError') throw err;
      }
      await wait(1500);
    }
  }

  // The database shuts down when nobody has used it for a while and takes up to
  // three minutes to start. The server says so with 503 and Retry-After, and the
  // page waits instead of leaving that to the visitor.
  const WAKE_LIMIT_MS = 5 * 60000;
  const isWaking = (response) => response.status === 503 && response.headers.has('Retry-After');

  async function databaseAwake() {
    const giveUpAt = Date.now() + WAKE_LIMIT_MS;
    while (Date.now() < giveUpAt) {
      await wait(4000);
      try {
        const response = await fetch('/api/health', {
          cache: 'no-store',
          signal: AbortSignal.timeout(20000)
        });
        if (response.ok) return true;
      } catch {
        // No answer at all. Asking again is all there is to do.
      }
    }
    return false;
  }

  /**
   * request() for a form. Asks the health route until the database is there and
   * then sends the form once more, as each copy uses up one of the few the
   * visitor may send. The request_key keeps the second from being stored twice.
   */
  async function send(url, options, say) {
    const response = await request(url, options);
    if (!isWaking(response)) return response;
    say(
      'Our database is starting up. Keep this page open: we send this for you as soon as it is ready, usually within 3 minutes.',
      'pending'
    );
    if (!(await databaseAwake())) return response;
    say('Sending…', 'pending');
    return request(url, options);
  }

  /* --------------------------------------------------------------- 4. feed */

  const itemsGrid = $('items-grid');
  const itemsMapEl = $('items-map');
  const searchInput = $('item-search');
  const heroSearch = $('hero-search');
  const heroForm = $('hero-search-form');
  const toggleViewBtn = $('toggle-view');
  const toggleViewLabel = $('toggle-view-label');
  const resultCount = $('result-count');
  const chips = [...document.querySelectorAll('.chip')];

  let allItems = [];
  let visibleItems = [];
  let activeType = 'ALL';
  let isMapView = false;

  // A calendar date has no time zone. Formatting it in the reader's own showed
  // the previous day to anyone west of Greenwich.
  const formatDate = (v) => {
    const d = new Date(v);
    return Number.isNaN(d.getTime())
      ? String(v ?? '')
      : d.toLocaleDateString(undefined, {
          day: 'numeric',
          month: 'short',
          year: 'numeric',
          timeZone: 'UTC'
        });
  };
  const formatTime = (v) => (typeof v === 'string' ? v.slice(0, 5) : '');

  const claimLabel = (item) => (item.type === 'FOUND' ? 'This is mine' : 'I found this');

  function metaLine(icon, text) {
    const p = document.createElement('p');
    p.className = 'item-card__meta';
    p.append(svg(icon), document.createTextNode(text));
    return p;
  }

  function placeholderMedia() {
    const box = document.createElement('div');
    box.className = 'item-card__placeholder';
    box.setAttribute('role', 'img');
    box.setAttribute('aria-label', 'No photo provided');
    const label = document.createElement('span');
    label.textContent = 'No photo';
    box.append(svg('i-camera'), label);
    return box;
  }

  /**
   * Stored photos are up to 1600 px wide. Cloudinary makes a small copy in the
   * browser's best format when its address asks for one.
   */
  const CLOUDINARY_UPLOAD = /^(https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/)/;
  const photoAt = (url, width) =>
    url.replace(CLOUDINARY_UPLOAD, `$1c_fill,g_auto,ar_4:3,w_${width},f_auto,q_auto/`);

  function mediaFor(item, alt) {
    if (!item.image_url) return placeholderMedia();
    const img = document.createElement('img');
    img.alt = alt;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.width = 400;
    img.height = 300;
    if (CLOUDINARY_UPLOAD.test(item.image_url)) {
      img.sizes = '(min-width: 40rem) 22rem, 92vw';
      img.srcset = [400, 800].map((w) => `${photoAt(item.image_url, w)} ${w}w`).join(', ');
    }
    img.src = item.image_url;
    img.addEventListener('error', () => {
      if (img.srcset)
        img.removeAttribute('srcset'); // falls back to the stored photo
      else img.replaceWith(placeholderMedia());
    });
    return img;
  }

  /**
   * The whole card is one control. Previously only a button inside it was
   * clickable, and the distinguishing details the reporter typed were never
   * rendered anywhere at all.
   */
  function itemCard(item) {
    const card = document.createElement('article');
    card.className = 'item-card';

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'item-card__button';
    button.dataset.id = item.id;
    // No aria-label here on purpose. The button's own text already names it,
    // and an aria-label that omits that visible text fails WCAG 2.5.3
    // (Label in Name), which breaks voice control: a user saying "This is
    // mine" would not match the element.

    const media = document.createElement('div');
    media.className = 'item-card__media';
    media.append(mediaFor(item, 'Photo of ' + item.item_name));

    const tag = document.createElement('span');
    const type = item.type === 'FOUND' ? 'FOUND' : 'LOST';
    tag.className = 'tag tag--' + type;
    tag.textContent = type;
    media.appendChild(tag);

    const body = document.createElement('div');
    body.className = 'item-card__body';

    const title = document.createElement('h3');
    title.className = 'item-card__title';
    title.textContent = item.item_name;

    body.append(
      title,
      metaLine('i-pin', item.location),
      metaLine(
        'i-clock',
        formatDate(item.date_found_lost) + ' · ' + formatTime(item.time_found_lost)
      )
    );

    if (item.unique_identifiers) {
      const marks = document.createElement('p');
      marks.className = 'item-card__marks';
      marks.textContent = item.unique_identifiers;
      body.appendChild(marks);
    }

    const cta = document.createElement('span');
    cta.className = 'item-card__cta';
    cta.append(document.createTextNode(claimLabel(item)), svg('i-arrow'));
    body.appendChild(cta);

    button.append(media, body);
    card.appendChild(button);
    return card;
  }

  function feedState(icon, message, actionLabel, onAction) {
    const wrap = document.createElement('div');
    wrap.className = 'feed-state';
    const p = document.createElement('p');
    p.textContent = message;
    const image = (icon === 'i-inbox' && game?.sprite('board')) || svg(icon);
    wrap.append(image, p);

    if (actionLabel) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn--primary';
      btn.textContent = actionLabel;
      btn.addEventListener('click', onAction);
      wrap.appendChild(btn);
    }
    return wrap;
  }

  function showSkeletons(n = 6) {
    itemsGrid.replaceChildren();
    for (let i = 0; i < n; i += 1) {
      const sk = document.createElement('div');
      sk.className = 'skeleton-card';
      itemsGrid.appendChild(sk);
    }
  }

  // Cards are added as the reader gets to them. The board can hold thousands,
  // and building them all made every keystroke in the search field slow.
  const CARDS_AT_ONCE = 24;
  const itemsMore = $('items-more');
  let waitingItems = [];

  function addCards() {
    const frag = document.createDocumentFragment();
    const cards = waitingItems.splice(0, CARDS_AT_ONCE).map((item) => {
      const card = itemCard(item);
      frag.appendChild(card);
      return card;
    });
    itemsGrid.appendChild(frag);
    cards.forEach(reveal);
    // The observer speaks up only when the marker comes into view, so it is
    // asked again: these cards may not have pushed the marker out of it.
    if (moreObserver && waitingItems.length) {
      moreObserver.unobserve(itemsMore);
      moreObserver.observe(itemsMore);
    }
  }

  const moreObserver =
    'IntersectionObserver' in window
      ? new IntersectionObserver(
          (entries) => {
            if (waitingItems.length && entries.at(-1).isIntersecting) addCards();
          },
          { rootMargin: '800px' }
        )
      : null;

  function showCounts() {
    const lost = allItems.filter((item) => item.type === 'LOST').length;
    const counts = { ALL: allItems.length, LOST: lost, FOUND: allItems.length - lost };
    chips.forEach((chip) => {
      chip.querySelector('.chip__count').textContent = counts[chip.dataset.filter];
    });
  }

  function renderItems(items) {
    itemsGrid.setAttribute('aria-busy', 'false');
    itemsGrid.replaceChildren();
    waitingItems = [];
    showCounts();

    const total = allItems.length;
    if (!total) {
      resultCount.textContent = '';
      itemsGrid.appendChild(
        feedState(
          'i-inbox',
          'The board is empty right now. Lost or found something? Pin up the first card.',
          'Report an item',
          goToReport
        )
      );
      return;
    }

    resultCount.textContent =
      items.length === total
        ? total + (total === 1 ? ' item' : ' items')
        : items.length + ' of ' + total + ' items';

    if (!items.length) {
      itemsGrid.appendChild(
        feedState('i-search', 'Nothing matches those filters.', 'Clear filters', resetFilters)
      );
      return;
    }

    waitingItems = [...items];
    do addCards();
    while (!moreObserver && waitingItems.length);
  }

  function applyFilter(fitMap = true) {
    const q = searchInput.value.toLowerCase().trim();

    visibleItems = allItems.filter((item) => {
      if (activeType !== 'ALL' && item.type !== activeType) return false;
      if (!q) return true;
      return [item.item_name, item.location, item.unique_identifiers]
        .filter(Boolean)
        .some((field) => String(field).toLowerCase().includes(q));
    });

    renderItems(visibleItems);
    if (isMapView) populateMap(visibleItems, fitMap);
  }

  function resetFilters() {
    activeType = 'ALL';
    searchInput.value = '';
    if (heroSearch) heroSearch.value = '';
    chips.forEach((c) => {
      const on = c.dataset.filter === 'ALL';
      c.classList.toggle('is-active', on);
      c.setAttribute('aria-pressed', String(on));
    });
    applyFilter();
  }

  chips.forEach((chip) => {
    chip.addEventListener('click', () => {
      activeType = chip.dataset.filter;
      chips.forEach((c) => {
        const on = c === chip;
        c.classList.toggle('is-active', on);
        c.setAttribute('aria-pressed', String(on));
      });
      applyFilter();
    });
  });

  let filterTimer;
  searchInput.addEventListener('input', () => {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(() => applyFilter(), 120);
  });

  const feedSection = $('feed');
  const smooth = () => (prefersReducedMotion() ? 'auto' : 'smooth');

  function goToReport() {
    $('report').scrollIntoView({ behavior: smooth(), block: 'start' });
  }

  function goToFeed(focusSearch) {
    feedSection.scrollIntoView({ behavior: smooth(), block: 'start' });
    // Focusing first would make the browser jump straight to the field and
    // cancel the smooth scroll, so it waits for the scroll to settle.
    if (focusSearch) setTimeout(() => searchInput.focus({ preventScroll: true }), 450);
  }

  // The hero search is the same filter, reached from the top of the page.
  if (heroForm) {
    heroForm.addEventListener('submit', (e) => {
      e.preventDefault();
      searchInput.value = heroSearch.value;
      applyFilter();
      goToFeed(false);
    });
  }

  // Hero shortcuts. Browse drops every filter first, so it always means
  // "show me everything" even after an earlier search.
  $('browse-items').addEventListener('click', () => {
    resetFilters();
    goToFeed(false);
  });

  // The bar at the bottom of a phone screen.
  const shortcuts = {
    browse: () => goToFeed(false),
    search: () => goToFeed(true),
    report: goToReport
  };
  document
    .querySelectorAll('[data-go]')
    .forEach((button) => button.addEventListener('click', shortcuts[button.dataset.go]));

  // "/" starts a search, as on many sites, unless the visitor is typing.
  document.addEventListener('keydown', (e) => {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target.closest('input, textarea') || itemModal.classList.contains('is-open')) return;
    if (cameraDialog.open) return;
    e.preventDefault();
    goToFeed(true);
  });

  const FEED_PAGE = 200; // rows the server sends at a time, see lib/store.js
  const MAX_ITEMS = 5000;
  let feedRun = 0;
  let feedFailed = false;
  let feedLoading = false;

  /** Search and shared links look only at what is loaded, so load everything. */
  async function fetchOlderItems(run) {
    let last = allItems;
    while (last.length >= FEED_PAGE && allItems.length < MAX_ITEMS) {
      const response = await request('/api/items?before=' + last[last.length - 1].id, {}, 20000);
      if (!response.ok) throw new Error('Feed responded ' + response.status);
      last = await response.json();
      if (run !== feedRun) return;
      allItems = allItems.concat(last);
    }
  }

  async function fetchItems() {
    const run = ++feedRun;
    feedFailed = false;
    feedLoading = true;
    sayMapStatus();
    showSkeletons();
    try {
      const giveUpAt = Date.now() + WAKE_LIMIT_MS;
      let response = await request('/api/items', {}, 20000);
      while (isWaking(response) && Date.now() < giveUpAt) {
        if (run !== feedRun) return;
        itemsGrid.setAttribute('aria-busy', 'false');
        itemsGrid.replaceChildren(
          feedState(
            'i-clock',
            'The board is waking up. This can take up to 3 minutes. It appears here by itself.'
          )
        );
        await wait(4000);
        if (run !== feedRun) return;
        response = await request('/api/items', {}, 20000);
      }
      // An error response is an object, not an array. Passing that straight
      // into the renderer used to throw and leave the feed silently blank.
      if (!response.ok) throw new Error('Feed responded ' + response.status);
      const data = await response.json();
      if (!Array.isArray(data)) throw new Error('Unexpected feed shape');

      if (run !== feedRun) return; // a newer load has taken over
      allItems = data;
      liveSince = Date.now();
      applyFilter(locationWatch === null);
      if (data.length >= FEED_PAGE) {
        await fetchOlderItems(run).catch((err) => console.error('Older items missing:', err));
        if (run !== feedRun) return;
        applyFilter(locationWatch === null);
      }
      openFromHash();
    } catch (err) {
      if (run !== feedRun) return;
      console.error('Could not load items:', err);
      allItems = [];
      itemsGrid.setAttribute('aria-busy', 'false');
      resultCount.textContent = '';
      itemsGrid.replaceChildren(
        feedState(
          'i-alert',
          err instanceof TypeError || !navigator.onLine
            ? 'We cannot reach the site. Please check your internet connection.'
            : "We couldn't load recent items.",
          'Try again',
          fetchItems
        )
      );
      feedFailed = true;
    } finally {
      if (run === feedRun) {
        feedLoading = false;
        sayMapStatus();
      }
    }
  }

  // Back online after a failed load: try again without being asked.
  window.addEventListener('online', () => {
    if (feedFailed) fetchItems();
  });

  /* ---------------------------------------------------------------- 5. map */

  // Both maps go through window.InocrealMap (public/map.js), which picks
  // Google Maps when a browser key is configured and falls back to a
  // self-hosted Leaflet/OpenStreetMap build otherwise. Nothing in this file
  // touches google.maps or L directly.
  const FALLBACK_NOTE = ' Showing the standard map instead.';
  const LIVE_EVERY_MS = 30000;
  let itemsMapPromise = null;

  function ensureItemsMap() {
    if (!itemsMapPromise) {
      itemsMapPromise = window.InocrealMap.create(itemsMapEl, {
        onFallback: (reason) => toast(reason + FALLBACK_NOTE, 'error')
      }).catch((err) => {
        console.error('Items map failed to load:', err);
        itemsMapPromise = null; // a later toggle gets a fresh attempt
        return null;
      });
    }
    return itemsMapPromise;
  }

  // Both providers accept an Element, which keeps the no-innerHTML rule intact.
  function popupFor(item) {
    const wrap = document.createElement('div');
    wrap.className = 'map-popup';

    const tag = document.createElement('span');
    const type = item.type === 'FOUND' ? 'FOUND' : 'LOST';
    tag.className = 'tag tag--' + type;
    tag.textContent = type;

    const title = document.createElement('h3');
    title.textContent = item.item_name;

    const actions = document.createElement('div');
    actions.className = 'popup-actions';

    const maps = document.createElement('a');
    maps.className = 'btn btn--secondary btn--sm';
    maps.target = '_blank';
    maps.rel = 'noopener noreferrer';
    maps.href =
      'https://www.google.com/maps/search/?api=1&query=' +
      encodeURIComponent(Number(item.latitude) + ',' + Number(item.longitude));
    maps.textContent = 'Open in Google Maps';

    const details = document.createElement('button');
    details.type = 'button';
    details.className = 'btn btn--primary btn--sm popup-detail-btn';
    details.dataset.id = item.id;
    details.textContent = 'View details';

    actions.append(maps, details);
    wrap.append(tag, title, metaLine('i-pin', item.location), actions);
    return wrap;
  }

  const hasPin = (item) => item.latitude != null && item.longitude != null;
  let pinsShown = 0;

  async function populateMap(items, fit) {
    const map = await ensureItemsMap();
    if (!map) return;

    const located = items.filter(hasPin);
    map.setMarkers(located, popupFor);
    // The first pins are shown even when they arrive by themselves: until then
    // the map was only a guess at the right part of the world.
    if (fit || (!pinsShown && locationWatch === null)) map.fitMarkers();
    pinsShown = located.length;
    sayMapStatus();
  }

  const liveBadge = $('live-badge');
  const mapStatus = $('map-status');
  let liveSince = 0; // when the board was last loaded, 0 if the last try failed
  let liveTimer = null;

  /** What the map shows, and whether it is up to date. */
  function sayMapStatus() {
    const pins = visibleItems.filter(hasPin).length;
    const rest = visibleItems.length - pins;
    let text = pins ? `${pins} ${pins === 1 ? 'item' : 'items'} on the map.` : 'No item has a pin.';
    if (rest) text += ` ${rest} without a pin: see Grid view.`;
    if (!visibleItems.length) text = allItems.length ? 'Nothing matches.' : 'No open items yet.';
    if (feedLoading) text = 'Loading items…';
    if (feedFailed) text = 'We cannot load the items. Trying again by itself.';

    const live = !feedLoading && !feedFailed && liveSince > 0;
    liveBadge.classList.toggle('is-live', live);
    liveBadge.textContent = live || feedLoading ? 'Live' : 'Not live';
    if (mapStatus.textContent !== text) mapStatus.textContent = text;
  }

  /** Loads what is new without touching what the visitor is looking at. */
  async function refreshItems() {
    const run = feedRun;
    const response = await request('/api/items', {}, 20000);
    if (!response.ok) throw new Error('Feed responded ' + response.status);
    const newest = await response.json();
    if (!Array.isArray(newest)) throw new Error('Unexpected feed shape');
    if (run !== feedRun) return; // a full load has taken over

    // Items older than a full page were loaded before and stay as they are.
    let items = newest;
    if (newest.length >= FEED_PAGE) {
      const oldest = newest.at(-1).id;
      const from = allItems.findIndex((item) => item.id === oldest);
      if (from < 0) {
        await fetchItems(); // too much is new to join the two
        return;
      }
      items = newest.concat(allItems.slice(from + 1));
    }
    const ids = (list) => list.map((item) => item.id).join();
    if (ids(items) === ids(allItems)) return;
    allItems = items;
    applyFilter(false);
  }

  let refreshing = false;

  async function keepLive() {
    if (document.hidden || feedLoading || refreshing) return;
    if (feedFailed) {
      await fetchItems();
      return;
    }
    refreshing = true;
    try {
      await refreshItems();
      liveSince = Date.now();
    } catch (err) {
      console.log('Map not refreshed:', err.message);
      liveSince = 0;
    }
    refreshing = false;
    sayMapStatus();
  }

  function setLive(on) {
    clearInterval(liveTimer);
    liveTimer = on ? setInterval(keepLive, LIVE_EVERY_MS) : null;
    if (on) keepLive();
  }

  document.addEventListener('visibilitychange', () => {
    if (isMapView && !document.hidden && Date.now() - liveSince > LIVE_EVERY_MS) keepLive();
  });

  /* Where the visitor is. Asked for only when a button is pressed: a question
     on page load comes before there is a reason to say yes, and one "no" is
     remembered for good. */
  const LOCATION_TROUBLE = {
    1: 'Location is blocked for this site. Allow it in your browser and try again.',
    2: 'Your device could not find its location. Turn on location and try again.',
    3: 'Finding your location took too long. Please try again.'
  };
  const locationTrouble = (err) => LOCATION_TROUBLE[err.code] || LOCATION_TROUBLE[2];
  // A laptop often knows only the district. Zooming in further would pretend more.
  const zoomFor = (accuracy) => (accuracy > 5000 ? 10 : accuracy > 500 ? 13 : 16);

  const showMeBtn = $('show-me');
  let locationWatch = null;

  function stopShowingMe() {
    if (locationWatch === null) return;
    navigator.geolocation.clearWatch(locationWatch);
    locationWatch = null;
    showMeBtn.setAttribute('aria-pressed', 'false');
    ensureItemsMap().then((map) => map?.hideMe());
  }

  async function startShowingMe() {
    const map = await ensureItemsMap();
    if (!map || !isMapView || locationWatch !== null) return;
    let found = false;
    showMeBtn.setAttribute('aria-pressed', 'true');
    const watch = navigator.geolocation.watchPosition(
      ({ coords }) => {
        if (watch !== locationWatch) return;
        map.showMe(coords.latitude, coords.longitude, coords.accuracy);
        if (!found) map.setView(coords.latitude, coords.longitude, zoomFor(coords.accuracy));
        found = true;
      },
      (err) => {
        console.log('Geolocation unavailable:', err.message);
        // Once found, a gap in the signal is no reason to give up.
        if (watch !== locationWatch || (found && err.code !== 1)) return;
        stopShowingMe();
        toast(locationTrouble(err), 'error');
      },
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 10000 }
    );
    locationWatch = watch;
  }

  showMeBtn.hidden = !navigator.geolocation;
  showMeBtn.addEventListener('click', () => {
    if (locationWatch === null) startShowingMe();
    else stopShowingMe();
  });

  toggleViewBtn.addEventListener('click', async () => {
    isMapView = !isMapView;
    itemsGrid.hidden = isMapView;
    itemsMapEl.hidden = !isMapView;
    $('map-bar').hidden = !isMapView;
    setLive(isMapView);
    toggleViewBtn.setAttribute('aria-pressed', String(isMapView));
    toggleViewLabel.textContent = isMapView ? 'Grid view' : 'Map view';
    toggleViewBtn.querySelector('use').setAttribute('href', isMapView ? '#i-grid' : '#i-map');

    if (!isMapView) {
      stopShowingMe();
      return;
    }

    itemsMapEl.classList.add('is-loading');
    const map = await ensureItemsMap();
    itemsMapEl.classList.remove('is-loading');

    if (!map) {
      toast('The map could not load. Please try again.', 'error');
      return;
    }

    // A map sized while its container is hidden comes back 0x0, so measure
    // it only after the reveal has been painted.
    requestAnimationFrame(() => {
      map.refresh();
      populateMap(visibleItems, locationWatch === null);
    });
  });

  /* ---------------------------------------------------- 6. location picker */

  const pickerEl = $('map-picker');
  const pinHint = $('pin-hint');
  const PIN_HINT = pinHint.textContent;
  const EXACT_ZOOM = 14; // from here on a tap marks a street, not a town
  let pickerMap = null;
  let pinChoice = 0; // counts the visitor's own changes to the pin

  function setPin(lat, lng) {
    // Writing to a hidden input fires no event, so the form cannot tell that
    // it is no longer the submission it was.
    reportKey = null;
    $('latitude').value = lat;
    $('longitude').value = lng;
    if (pickerMap) pickerMap.setPin(lat, lng);
    removePinBtn.hidden = false;
  }

  // Also needed after posting: form.reset() leaves hidden inputs as they are,
  // and the next report would be published at the place of the previous one.
  function clearPin() {
    pinChoice++;
    reportKey = null;
    $('latitude').value = '';
    $('longitude').value = '';
    if (pickerMap) pickerMap.clearPin();
    pinHint.textContent = PIN_HINT;
    removePinBtn.hidden = true;
  }

  const removePinBtn = $('remove-pin');
  removePinBtn.addEventListener('click', () => {
    clearPin();
    locateBtn.focus();
  });

  let pickerPromise = null;

  // Idempotent: the observer below, and the "use my location" button, both
  // reach for the picker and must not build it twice.
  function ensurePicker() {
    if (!pickerPromise) pickerPromise = initPicker();
    return pickerPromise;
  }

  async function initPicker() {
    pickerEl.classList.add('is-loading');
    try {
      pickerMap = await window.InocrealMap.create(pickerEl, {
        onFallback: (reason) => toast(reason + FALLBACK_NOTE, 'error')
      });
      pickerMap.onClick((lat, lng) => {
        pinChoice++;
        setPin(lat, lng);
        const zoom = pickerMap.zoom();
        if (zoom >= EXACT_ZOOM) {
          pinHint.textContent = 'Pin set.';
          return;
        }
        pickerMap.setView(lat, lng, Math.min(zoom + 4, EXACT_ZOOM));
        pinHint.textContent = 'Pin set. Tap again to put it on the exact place.';
      });
      if ($('latitude').value) pickerMap.setPin($('latitude').value, $('longitude').value);
    } catch (err) {
      // A pin is optional - the typed location is the required field - so the
      // form stays usable and says so rather than leaving an empty grey box.
      console.error('Location picker failed to load:', err);
      const note = document.createElement('p');
      note.className = 'map-fallback';
      note.textContent = 'The map could not load. The location you typed above is enough. ';
      const again = document.createElement('button');
      again.type = 'button';
      again.className = 'btn btn--secondary btn--sm';
      again.textContent = 'Load the map again';
      again.addEventListener('click', () => {
        pickerEl.replaceChildren();
        pickerPromise = null;
        ensurePicker();
      });
      note.append(again);
      pickerEl.replaceChildren(note);
    } finally {
      pickerEl.classList.remove('is-loading');
    }
  }

  const position = (options) =>
    new Promise((resolve, reject) =>
      navigator.geolocation.getCurrentPosition(({ coords }) => resolve(coords), reject, options)
    );

  /**
   * Precise if possible. Indoors that often fails, and a rough answer still
   * helps. Never a remembered position: the pin says where the visitor is now.
   */
  const whereAmI = () =>
    position({ enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }).catch((err) => {
      if (err.code === 1) throw err;
      return position({ enableHighAccuracy: false, timeout: 10000, maximumAge: 0 });
    });

  const PIN_ACCURACY_M = 1000; // a rougher position is an area, not a place
  const locateBtn = $('use-my-location');
  locateBtn.hidden = !navigator.geolocation;
  locateBtn.addEventListener('click', async () => {
    locateBtn.disabled = true;
    ensurePicker();
    const choice = pinChoice;
    try {
      const { latitude, longitude, accuracy } = await whereAmI();
      await ensurePicker();
      if (choice !== pinChoice) return; // the map was tapped while this took its time
      if (accuracy > PIN_ACCURACY_M && $('latitude').value) {
        pinHint.textContent = 'Your device knows only your area. The pin stays where it was.';
        return;
      }
      pickerMap?.setView(latitude, longitude, zoomFor(accuracy));
      if (accuracy <= PIN_ACCURACY_M) {
        setPin(latitude, longitude);
        // People often report from home, and the pin is public.
        pinHint.textContent = `Pin set where you are now, to within ${Math.max(5, Math.round(accuracy))} m. Everyone will see it. Tap the map to move it.`;
      } else {
        pinHint.textContent = 'Your device knows only your area. Tap the exact place on the map.';
      }
    } catch (err) {
      console.log('Geolocation unavailable:', err.message);
      toast(locationTrouble(err) + ' Or tap the map.', 'error');
    } finally {
      locateBtn.disabled = false;
    }
  });

  /* --------------------------------------------------------- 7. file input */

  const fileInput = $('image');
  const fileDrop = $('file-drop');
  const fileName = $('file-name');
  const filePreview = $('file-preview');
  const takeBtn = $('take-photo');
  const takeLabel = takeBtn.lastChild; // the words after the picture
  const cameraDialog = $('camera');
  const MAX_BYTES = 4 * 1024 * 1024;

  const SHRINK_ABOVE = 1024 * 1024;
  const MAX_SIDE = 1600; // the server keeps no more than this either
  const ACCEPTED = fileInput.accept.split(',');

  /**
   * Phone photos are often larger than the server accepts, so scale them down.
   * A format it does not accept becomes a JPEG, if this browser can read it.
   */
  async function shrinkPhoto(file) {
    if (file.size <= SHRINK_ABOVE && ACCEPTED.includes(file.type)) return file;
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff'; // JPEG has no transparency and would show black
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
    if (!blob || (blob.size >= file.size && ACCEPTED.includes(file.type))) return file;
    return new File([blob], file.name.replace(/\.[^.]*$/, '') + '.jpg', { type: 'image/jpeg' });
  }

  let photoUrl = ''; // of the chosen photo, for the two places that show it

  function showPhoto(file) {
    if (photoUrl) URL.revokeObjectURL(photoUrl);
    photoUrl = file ? URL.createObjectURL(file) : '';
    fileDrop.classList.toggle('has-file', Boolean(file));
    fileName.textContent = file ? file.name : 'Add a photo';
    takeLabel.data = file ? 'Take another' : 'Take photo';
    if (file) filePreview.src = photoUrl;
    else filePreview.removeAttribute('src');
    showProgress();
  }

  let photoJob = 0;
  let photoReady = Promise.resolve(); // posting waits for this
  let preparing = false;
  let photo = null; // the one that will be sent

  /** Whether the browser can show the file, whatever its name says it is. */
  async function opens(file) {
    const img = document.createElement('img');
    img.src = URL.createObjectURL(file);
    try {
      await img.decode();
      return true;
    } catch {
      return false;
    } finally {
      URL.revokeObjectURL(img.src);
    }
  }

  async function preparePhoto(original) {
    const job = ++photoJob;
    let file = original;
    preparing = true;
    fileName.textContent = 'Preparing the photo…'; // takes seconds on a slow phone
    try {
      file = await shrinkPhoto(original);
    } catch (err) {
      // Not fatal: the photo may still be small enough as it is.
      console.log('Photo not scaled down:', err.message);
    }

    // Checked here as well as server-side so the person finds out before
    // waiting through an upload that is going to be rejected anyway.
    let problem = '';
    if (!ACCEPTED.includes(file.type) || (file === original && !(await opens(file)))) {
      problem = 'We cannot use that file. Please choose a JPEG, PNG or WebP photo.';
    } else if (file.size > MAX_BYTES) {
      problem = 'That photo is over 4 MB. Please choose a smaller one.';
    }
    if (job !== photoJob) return; // another photo was chosen meanwhile

    preparing = false;
    if (!problem) photo = file;
    showPhoto(photo); // after a problem still the one chosen before, if any
    if (problem) toast(problem, 'error');
    if (photo) clearInvalid(fileInput);
    else markInvalid(fileInput, problem);
  }

  function usePhoto(file) {
    reportKey = null; // no longer the submission it was
    photoReady = preparePhoto(file);
  }

  /**
   * Takes the photo out of a file field. The field is emptied, or choosing the
   * same photo again would be no change. Closing the file window without a choice
   * leaves the photo as it is.
   */
  function takeFrom(field) {
    const [file] = field.files;
    field.value = '';
    if (file) usePhoto(file);
  }

  fileInput.addEventListener('change', () => takeFrom(fileInput));

  // A phone opens its camera app for a field marked "capture". Other browsers
  // do not know that mark and would open a file window, so they get a camera
  // on the page.
  const phoneCamera = $('phone-camera');
  const hasCameraApp = 'capture' in phoneCamera;

  phoneCamera.addEventListener('change', () => takeFrom(phoneCamera));

  const browse = () => fileInput.click();
  takeBtn.hidden = !hasCameraApp && !navigator.mediaDevices?.getUserMedia;
  takeBtn.addEventListener('click', () => {
    if (hasCameraApp) phoneCamera.click();
    else openCamera();
  });
  $('browse-photo').addEventListener('click', browse);
  $('photo-actions').hidden = false;

  /* The camera on the page. */
  const cameraView = $('camera-view');
  const cameraStatus = $('camera-status');
  const shootBtn = $('camera-shoot');
  const switchBtn = $('camera-switch');
  const CAMERA_TROUBLE = {
    NotAllowedError:
      'The camera is blocked. Allow it for this site in your browser, then try again. Or browse for a photo.',
    NotFoundError: 'No camera found. Please browse for a photo instead.',
    NotReadableError: 'Another program is using the camera. Close it and try again.'
  };
  let cameraStream = null;
  let cameraRun = 0; // what a camera that starts too late is recognised by

  function stopCamera() {
    cameraRun++;
    cameraStream?.getTracks().forEach((track) => track.stop());
    cameraStream = null;
    cameraView.srcObject = null;
    shootBtn.disabled = true;
  }

  async function startCamera(deviceId) {
    stopCamera();
    const run = cameraRun;
    cameraStatus.textContent = 'Starting the camera. Your browser may ask you to allow it.';
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          width: { ideal: 1920 },
          height: { ideal: 1080 },
          ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: 'environment' })
        }
      });
      if (run !== cameraRun) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      cameraStream = stream;
      stream.getVideoTracks()[0].addEventListener('ended', () => {
        if (run !== cameraRun) return;
        stopCamera();
        cameraStatus.textContent = 'The camera stopped. Close this window and try again.';
      });
      cameraView.srcObject = stream;
      await cameraView.play();
      if (run !== cameraRun) return;
      shootBtn.disabled = false;
      // Unless the visitor has moved on to another button.
      if (document.activeElement === cameraDialog) shootBtn.focus();
      cameraStatus.textContent = 'Hold the item in front of the camera.';
      switchBtn.hidden = (await cameras()).length < 2;
    } catch (err) {
      if (run !== cameraRun) return;
      console.log('Camera unavailable:', err.name, err.message);
      stopCamera();
      cameraStatus.textContent =
        CAMERA_TROUBLE[err.name] || 'The camera did not start. Please browse for a photo instead.';
    }
  }

  const cameras = async () =>
    (await navigator.mediaDevices.enumerateDevices()).filter(({ kind }) => kind === 'videoinput');

  function openCamera() {
    switchBtn.hidden = true;
    cameraDialog.showModal();
    cameraDialog.focus();
    startCamera();
  }

  // The camera first: a tab in the background may get the "close" event late.
  function closeCamera() {
    stopCamera();
    cameraDialog.close();
  }

  shootBtn.addEventListener('click', async () => {
    const run = cameraRun;
    const canvas = document.createElement('canvas');
    canvas.width = cameraView.videoWidth;
    canvas.height = cameraView.videoHeight;
    canvas.getContext('2d').drawImage(cameraView, 0, 0);
    shootBtn.disabled = true;
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
    if (run !== cameraRun) return; // closed meanwhile
    if (!blob) {
      shootBtn.disabled = false;
      cameraStatus.textContent = 'That did not work. Please try again.';
      return;
    }
    closeCamera();
    usePhoto(new File([blob], 'photo.jpg', { type: 'image/jpeg' }));
  });

  switchBtn.addEventListener('click', async () => {
    const current = cameraStream?.getVideoTracks()[0].getSettings().deviceId;
    const all = await cameras();
    const next = all[(all.findIndex((c) => c.deviceId === current) + 1) % all.length];
    if (cameraDialog.open) startCamera(next?.deviceId);
  });

  $('camera-browse').addEventListener('click', () => {
    closeCamera();
    browse();
  });
  $('camera-close').addEventListener('click', closeCamera);
  cameraDialog.addEventListener('close', stopCamera); // the Escape key
  // Nobody expects the camera to stay on behind another tab.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && cameraDialog.open) closeCamera();
  });

  /* ------------------------------------------------------- 8. report form */

  const reportForm = $('report-form');
  const reportStatus = $('report-status');
  const reportSubmit = $('report-submit');

  // Kept until the report is accepted, so pressing the button again after a
  // lost connection repeats the same submission. Editing the form makes it a
  // different one, which needs its own key.
  let reportKey = null;

  ['input', 'change'].forEach((type) =>
    reportForm.addEventListener(type, (e) => {
      clearInvalid(e.target);
      // The code is not part of the report.
      if (e.target !== codeInput) reportKey = null;
      showProgress();
    })
  );

  /* What the form cannot do without. Used to check it before posting, and to
     show how far the reporter has come. */
  const REQUIRED = [
    [$('item_name'), (v) => v.trim().length >= 2, 'Please give the item a short name.'],
    [fileInput, () => Boolean(photo) || preparing, 'A photo is required.'],
    [$('location'), (v) => v.trim().length >= 2, 'Please say roughly where it was.'],
    [
      $('date_found_lost'),
      // With a time, as a date alone is read as UTC: today would still be in
      // the future in India until 05:30.
      (v) => Boolean(v) && new Date(v + 'T00:00:00') <= new Date(),
      'Please pick a date that is not in the future.'
    ],
    [$('time_found_lost'), (v) => Boolean(v), 'Please pick a time.'],
    [$('contact_info'), isContact, 'Please enter a valid email address or phone number.']
  ];

  const progress = $('report-progress');
  const progressBar = progress.querySelector('.progress__bar');
  progressBar.append(...REQUIRED.map(() => document.createElement('i')));
  progress.hidden = false;

  const preview = $('report-preview');
  preview.hidden = false;

  /** Progress, and the card as it will look on the board. */
  function showProgress() {
    const done = REQUIRED.map(([input, test]) => test(input.value.trim()));
    const count = done.filter(Boolean).length;
    [...progressBar.children].forEach((square, i) => square.classList.toggle('is-done', i < count));
    progress.querySelector('.progress__text').textContent =
      count === REQUIRED.length
        ? 'All filled in. Ready to post.'
        : `${count} of ${REQUIRED.length} filled in`;
    reportForm.querySelectorAll('.fieldset').forEach((set) => {
      const own = done.filter((_, i) => set.contains(REQUIRED[i][0]));
      set.classList.toggle('is-done', own.every(Boolean));
    });

    const date = $('date_found_lost').value;
    const time = $('time_found_lost').value;
    const box = $('preview-card');
    const shownPhoto = box.querySelector('img');
    const card = itemCard({
      type: reportForm.elements.type.value,
      item_name: $('item_name').value.trim() || 'Item name',
      location: $('location').value.trim() || 'Where it was',
      date_found_lost: date || 'Date',
      time_found_lost: time || 'time',
      unique_identifiers: $('unique_identifiers').value.trim(),
      image_url: photoUrl
    });
    // Loading the same photo again at every keystroke would make it flicker.
    if (photoUrl && shownPhoto?.src === photoUrl) card.querySelector('img').replaceWith(shownPhoto);
    box.replaceChildren(card);
  }

  /* The email address is confirmed with a code before the report is posted: the
     private link goes there, and a typing mistake would give it to a stranger. */
  const contactInput = $('contact_info');
  const codeField = $('email-code');
  const codeEntry = $('code-entry');
  const codeInput = $('email-code-input');
  const codeHint = $('email-code-hint');
  const submitLabel = reportSubmit.textContent.trim();
  // Both { address, value }, where the value is a secret that goes with the code:
  // of a request the server has not answered yet, and of the last code sent.
  let asking = null;
  let challenge = null;
  let confirmedEmail = null; // { address, proof }, good for further reports too
  let skippedEmail = null; // address the reporter chose not to confirm
  let fieldFor = null; // address the code field is shown for

  const typedAddress = () => contactInput.value.trim().toLowerCase();

  function showCodeField(address, hint) {
    const usable = challenge?.address === address;
    fieldFor = address;
    codeEntry.hidden = !usable;
    codeHint.textContent = hint;
    codeField.hidden = false;
    reportSubmit.textContent = usable ? 'Confirm code and post' : submitLabel;
    (usable ? codeInput : $('resend-code')).focus();
  }

  function hideCodeField() {
    fieldFor = null;
    codeInput.value = '';
    clearInvalid(codeInput);
    codeField.hidden = true;
    reportSubmit.textContent = submitLabel;
  }

  contactInput.addEventListener('input', () => {
    if (!codeField.hidden && typedAddress() !== fieldFor) hideCodeField();
  });

  $('resend-code').addEventListener('click', () => {
    if (reportSubmit.disabled) return;
    hideCodeField();
    reportForm.requestSubmit();
  });

  $('skip-code').addEventListener('click', () => {
    if (reportSubmit.disabled) return;
    skippedEmail = typedAddress();
    hideCodeField();
    reportForm.requestSubmit();
  });

  const sayReport = (text, kind) => setStatus(reportStatus, text, kind);

  const postJson = (url, body) =>
    send(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      },
      sayReport
    );

  /** Ask for a code, and show what to do next either way. */
  async function sendCode(address) {
    setStatus(reportStatus, 'Sending a code to your email address…', 'pending');
    // The same request until there is an answer, or a lost reply would lead to a
    // second email with a different code.
    if (asking?.address !== address) asking = { address, value: newRequestKey() };
    let problem = 'We could not send a code. Try again, or post without email.';
    try {
      const response = await postJson('/api/email-codes', {
        email: address,
        challenge: asking.value
      });
      const data = await response.json().catch(() => ({}));
      if (response.ok && data.sent) {
        challenge = asking;
        problem = null;
      } else if (data.error) {
        problem = data.error;
      }
      if ('sent' in data || data.error) asking = null;
    } catch (err) {
      console.error('Code not sent:', err);
    }

    if (!problem) {
      showCodeField(
        address,
        `We sent a 6-digit code to ${address}. It works for 10 minutes. If you cannot find it, check your spam folder.`
      );
      setStatus(
        reportStatus,
        'Not posted yet. Enter the code we emailed you, then press the button again.',
        'pending'
      );
      return;
    }
    showCodeField(
      address,
      challenge?.address === address
        ? 'The last code we sent you still works, until 10 minutes after it was sent.'
        : 'Without a confirmed email address, messages about your item appear only on your private page.'
    );
    setStatus(reportStatus, 'Not posted yet. ' + problem, 'error');
  }

  /**
   * @returns {Promise<string|null>} the proof to post with, '' to post without
   *   email, or null if the reporter has to do something first
   */
  async function confirmEmail(address) {
    if (!EMAIL_RE.test(address) || skippedEmail === address) return '';
    if (confirmedEmail?.address === address) return confirmedEmail.proof;
    if (fieldFor !== address || challenge?.address !== address) {
      await sendCode(address);
      return null;
    }

    const fail = (message) => {
      markInvalid(codeInput, message);
      setStatus(reportStatus, 'Not posted yet. ' + message, 'error');
      codeInput.focus();
      return null;
    };
    const code = codeInput.value.replace(/\s/g, '');
    if (!/^\d{6}$/.test(code)) return fail('Please enter the 6 digits from our email.');

    setStatus(reportStatus, 'Checking the code…', 'pending');
    try {
      const response = await postJson('/api/email-codes/confirm', {
        email: address,
        challenge: challenge.value,
        code
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.email_proof) {
        return fail(data.error || 'We could not check the code. Please try again.');
      }
      confirmedEmail = { address, proof: data.email_proof };
    } catch (err) {
      console.error('Code not checked:', err);
      return fail('We could not check the code. Please try again.');
    }
    hideCodeField();
    return confirmedEmail.proof;
  }

  /** The link is the only way back to a report, so it is never just a toast. */
  function showManageLink(url) {
    const link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'Open your private page';
    reportStatus.append(
      document.createElement('br'),
      link,
      document.createTextNode(
        ' and save its address. It shows the messages you receive and closes the report. We cannot recover it for you.'
      )
    );
  }

  reportForm.addEventListener('submit', async (e) => {
    e.preventDefault();

    let firstBad = null;
    REQUIRED.forEach(([input, test, message]) => {
      if (test(input.value)) {
        clearInvalid(input);
      } else {
        markInvalid(input, message);
        if (!firstBad) firstBad = input;
      }
    });

    if (firstBad) {
      setStatus(reportStatus, 'Please fix the highlighted fields.', 'error');
      game?.play('error');
      firstBad.focus({ preventScroll: true });
      fieldOf(firstBad)?.scrollIntoView({ behavior: smooth(), block: 'center' });
      return;
    }

    reportSubmit.disabled = true;
    setStatus(reportStatus, 'Posting…', 'pending');

    try {
      await photoReady;
      if (!photo) {
        setStatus(reportStatus, 'Please choose another photo.', 'error');
        return;
      }
      const address = typedAddress();
      const proof = await confirmEmail(address);
      if (proof === null) return;

      setStatus(reportStatus, 'Posting…', 'pending');
      reportKey = reportKey || newRequestKey();
      const body = new FormData(reportForm);
      body.set('image', photo);
      body.set('request_key', reportKey);
      if (proof) {
        body.set('email_proof', proof);
        body.delete('without_email');
      }
      const response = await send('/api/items', { method: 'POST', body }, sayReport);
      const data = await response.json().catch(() => ({}));

      // The report is stored, but the reply was cut off and took the private
      // link with it. Asking again with the same key returns it.
      if (response.ok && !data.manage_url) throw new Error('Incomplete reply');

      if (!response.ok) {
        // The proof has run out. The next press sends a new code.
        if (data.code === 'email_not_confirmed') confirmedEmail = null;
        setStatus(reportStatus, data.error || 'We could not post that. Please try again.', 'error');
        return;
      }

      reportKey = null;
      skippedEmail = null;
      hideCodeField();
      reportForm.reset();
      photo = null;
      showPhoto(null);
      clearPin();

      let posted = 'Posted.';
      if (data.confirmation_email_sent) {
        posted +=
          ' We also emailed you your private link. If you cannot find it, check your spam folder.';
      } else if (EMAIL_RE.test(address) && !data.contact_confirmed) {
        posted +=
          ' Your email address is not confirmed, so we will not email you. Messages appear only on your private page.';
      }
      setStatus(reportStatus, posted, 'success');
      if (data.manage_url) showManageLink(data.manage_url);
      toast('Your item is now live.', 'success');
      game?.celebrate(reportSubmit);
      fetchItems();
    } catch (err) {
      console.error('Report failed:', err);
      setStatus(
        reportStatus,
        'We could not confirm that your report arrived. Press the button again: it will not be posted twice.',
        'error'
      );
    } finally {
      reportSubmit.disabled = false;
    }
  });

  /* ------------------------------------------- 9. item detail + claim relay */

  const itemModal = $('item-modal');
  const claimForm = $('claim-form');
  const claimStatus = $('claim-status');
  const claimSubmit = $('claim-submit');
  const claimMessage = $('claim-message');
  const claimContact = $('claim-contact');
  const startClaimBtn = $('start-claim');
  const shareBtn = $('share-item');
  let lastFocused = null;
  let claimKey = null; // as reportKey, for the message form

  function trapFocus(e) {
    if (e.key === 'Escape') {
      closeItem();
      return;
    }
    if (e.key !== 'Tab') return;

    const focusable = [...itemModal.querySelectorAll('button, input, textarea, a[href]')].filter(
      (el) => !el.disabled && el.offsetParent !== null
    );
    if (!focusable.length) return;

    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  function openItemDetail(id) {
    const item = allItems.find((i) => String(i.id) === String(id));
    if (!item) return;

    lastFocused = document.activeElement;

    const media = $('detail-media');
    media.replaceChildren(mediaFor(item, 'Photo of ' + item.item_name));

    const tag = $('detail-tag');
    const type = item.type === 'FOUND' ? 'FOUND' : 'LOST';
    tag.className = 'tag tag--' + type;
    tag.textContent = type;

    $('detail-name').textContent = item.item_name;
    $('detail-location').textContent = item.location;
    $('detail-when').textContent =
      formatDate(item.date_found_lost) + ' at ' + formatTime(item.time_found_lost);

    // The reporter typed these to prove ownership later. Hiding them made the
    // field pointless; showing them is the whole reason it is collected.
    const marksRow = $('detail-marks-row');
    if (item.unique_identifiers) {
      $('detail-marks').textContent = item.unique_identifiers;
      marksRow.hidden = false;
    } else {
      marksRow.hidden = true;
    }

    $('start-claim-label').textContent = claimLabel(item);
    // reset() restores every control in the form to its value attribute, and
    // the hidden id input has none - so it must run before the id is written,
    // not after, or the claim posts to /api/items//claim and 404s.
    claimForm.reset();
    claimKey = null;
    claimSubmit.disabled = false;
    $('claim-item-id').value = item.id;

    claimForm.hidden = true;
    startClaimBtn.hidden = false;
    game?.play('open');
    setStatus(claimStatus, '', null);

    itemModal.classList.add('is-open');
    itemModal.removeAttribute('aria-hidden');
    document.body.style.overflow = 'hidden';
    itemModal.querySelector('.detail').scrollTop = 0;
    itemModal.querySelector('[data-close]').focus();
    document.addEventListener('keydown', trapFocus);

    // Deep link, so a listing can be shared or reopened on refresh.
    history.replaceState(null, '', '#item-' + item.id);
  }

  function closeItem() {
    if (!itemModal.classList.contains('is-open')) return;
    itemModal.classList.remove('is-open');
    itemModal.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
    document.removeEventListener('keydown', trapFocus);
    history.replaceState(null, '', location.pathname + location.search);
    if (lastFocused) lastFocused.focus();
  }

  function openFromHash() {
    const match = /^#item-(\d+)$/.exec(location.hash);
    if (match) openItemDetail(match[1]);
  }

  startClaimBtn.addEventListener('click', () => {
    startClaimBtn.hidden = true;
    claimForm.hidden = false;
    claimMessage.focus();
  });

  shareBtn.addEventListener('click', async () => {
    const link = { title: $('detail-name').textContent, url: location.href };
    try {
      if (navigator.share) {
        await navigator.share(link);
      } else {
        await navigator.clipboard.writeText(link.url);
        toast('Link copied.', 'success');
      }
    } catch (err) {
      // Closing the share sheet is not an error.
      if (err.name !== 'AbortError') toast('Copy the address of this page to share it.', 'error');
    }
  });

  document.addEventListener('click', (e) => {
    const card = e.target.closest('.item-card__button');
    if (card) openItemDetail(card.dataset.id);

    const popupBtn = e.target.closest('.popup-detail-btn');
    if (popupBtn) openItemDetail(popupBtn.dataset.id);

    if (e.target.closest('[data-close]') || e.target === itemModal) closeItem();
  });

  window.addEventListener('hashchange', () => {
    if (!location.hash) closeItem();
    else openFromHash();
  });

  claimForm.addEventListener('input', (e) => {
    clearInvalid(e.target);
    claimKey = null;
  });

  claimForm.addEventListener('submit', async (e) => {
    e.preventDefault();

    const message = claimMessage.value.trim();
    const contact = claimContact.value.trim();
    let bad = null;

    if (message.length < 10) {
      markInvalid(claimMessage);
      bad = claimMessage;
    } else {
      clearInvalid(claimMessage);
    }

    if (!isContact(contact)) {
      markInvalid(claimContact);
      if (!bad) bad = claimContact;
    } else {
      clearInvalid(claimContact);
    }

    if (bad) {
      bad.focus();
      return;
    }

    // Sending can take minutes while the database starts. The visitor may have
    // opened another item by then, which clears claimKey, and that item's form
    // must not show or do anything on behalf of this one.
    const key = claimKey || newRequestKey();
    claimKey = key;
    const id = $('claim-item-id').value;
    const say = (text, kind) => {
      if (claimKey === key) setStatus(claimStatus, text, kind);
    };
    const fail = (text) => {
      say(text, 'error');
      if (claimKey !== key || !itemModal.classList.contains('is-open')) toast(text, 'error');
      if (claimKey === key) claimSubmit.disabled = false;
    };

    claimSubmit.disabled = true;
    say('Sending…', 'pending');

    try {
      const response = await send(
        '/api/items/' + encodeURIComponent(id) + '/claim',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message, claimant_contact: contact, request_key: key })
        },
        say
      );
      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        fail(data.error || 'We could not send that. Please try again.');
        return;
      }

      toast(data.delivered ? 'Your message was sent.' : 'Your message was saved.', 'success');
      if (claimKey !== key) return;
      // The button stays off, as another press would be a second message.
      say(data.message || 'Your message was saved.', 'success');
      claimKey = null;
      game?.celebrate(claimSubmit);
      setTimeout(() => {
        if ($('claim-item-id').value === id) closeItem();
      }, 2200);
    } catch (err) {
      console.error('Claim failed:', err);
      fail(
        'We could not confirm that your message arrived. Send it again: it will not be delivered twice.'
      );
    }
  });

  /* ------------------------------------------------------- 10. PWA install */

  const installBtn = $('install-prompt');
  let deferredPrompt = null;

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    installBtn.hidden = false;
  });

  installBtn.addEventListener('click', async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    deferredPrompt = null;
    installBtn.hidden = true;
  });

  window.addEventListener('appinstalled', () => {
    installBtn.hidden = true;
    deferredPrompt = null;
    toast('Inocreal is installed.', 'success');
  });

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker
        .register('/sw.js')
        .catch((err) => console.log('SW registration failed:', err));
    });
  }

  /* ------------------------------------------------------------- 11. init */

  // The picker is built only once the report form is near the viewport.
  // Building it on load cost every visitor a map load - billable on Google
  // Maps - when most visitors only ever search.
  const reportSection = $('report');
  if ('IntersectionObserver' in window) {
    const pickerObserver = new IntersectionObserver(
      (entries, obs) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        obs.disconnect();
        ensurePicker();
      },
      { rootMargin: '300px' }
    );
    pickerObserver.observe(reportSection);
  } else {
    ensurePicker();
  }

  showProgress();
  fetchItems();
})();
