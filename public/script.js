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

  /* ------------------------------------------------------------- 1. theme */

  const themeToggle = $('theme-toggle');
  const root = document.documentElement;

  const systemPrefersDark = () => window.matchMedia('(prefers-color-scheme: dark)').matches;
  const activeTheme = () => root.getAttribute('data-theme') || (systemPrefersDark() ? 'dark' : 'light');

  themeToggle.addEventListener('click', () => {
    const next = activeTheme() === 'dark' ? 'light' : 'dark';
    root.setAttribute('data-theme', next);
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
    el.append(svg(kind === 'error' ? 'i-alert' : 'i-check'), document.createTextNode(message));
    toasts.appendChild(el);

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

  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;
  const PHONE_RE = /^\+?[\d\s().-]{7,20}$/;
  const isContact = (v) => EMAIL_RE.test(v) || PHONE_RE.test(v);

  function setStatus(el, text, kind) {
    el.textContent = text;
    el.className = 'form-status' + (kind ? ` is-${kind}` : '');
  }

  /* --------------------------------------------------------------- 4. feed */

  const itemsGrid = $('items-grid');
  const itemsMapEl = $('items-map');
  const searchInput = $('item-search');
  const toggleViewBtn = $('toggle-view');
  const toggleViewLabel = $('toggle-view-label');

  let allItems = [];
  let isMapView = false;
  let itemsMap = null;
  let markers = [];

  const formatDate = (v) => {
    const d = new Date(v);
    return Number.isNaN(d.getTime())
      ? String(v ?? '')
      : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  };
  const formatTime = (v) => (typeof v === 'string' ? v.slice(0, 5) : '');

  function metaLine(icon, text) {
    const p = document.createElement('p');
    p.className = 'item-card__meta';
    p.append(svg(icon), document.createTextNode(text));
    return p;
  }

  function claimButton(item, extraClass) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `btn ${extraClass} claim-btn`;
    btn.dataset.id = item.id;
    btn.dataset.item = item.item_name;
    btn.append(
      svg('i-message'),
      document.createTextNode(item.type === 'FOUND' ? 'This is mine' : 'I found this')
    );
    return btn;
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

  function itemCard(item) {
    const card = document.createElement('article');
    card.className = 'item-card';

    const media = document.createElement('div');
    media.className = 'item-card__media';

    // A themed element rather than a data-URI image: a baked-in placeholder
    // colour is a bright block in dark mode and cannot follow the tokens.
    if (item.image_url) {
      const img = document.createElement('img');
      img.src = item.image_url;
      img.alt = `Photo of ${item.item_name}`;
      img.loading = 'lazy';
      img.decoding = 'async';
      img.width = 400;
      img.height = 300;
      img.addEventListener('error', () => img.replaceWith(placeholderMedia()), { once: true });
      media.appendChild(img);
    } else {
      media.appendChild(placeholderMedia());
    }

    const tag = document.createElement('span');
    const type = item.type === 'FOUND' ? 'FOUND' : 'LOST';
    tag.className = `tag tag--${type}`;
    tag.textContent = type;

    media.appendChild(tag);

    const body = document.createElement('div');
    body.className = 'item-card__body';

    const title = document.createElement('h3');
    title.className = 'item-card__title';
    title.textContent = item.item_name;

    const actions = document.createElement('div');
    actions.className = 'item-card__actions';
    actions.appendChild(claimButton(item, 'btn--secondary btn--block'));

    body.append(
      title,
      metaLine('i-pin', item.location),
      metaLine('i-clock', `${formatDate(item.date_found_lost)} · ${formatTime(item.time_found_lost)}`),
      actions
    );

    card.append(media, body);
    return card;
  }

  function feedState(icon, message) {
    const wrap = document.createElement('div');
    wrap.className = 'feed-state';
    const p = document.createElement('p');
    p.textContent = message;
    wrap.append(svg(icon), p);
    return wrap;
  }

  function showSkeletons(n = 6) {
    itemsGrid.replaceChildren();
    for (let i = 0; i < n; i += 1) {
      const s = document.createElement('div');
      s.className = 'skeleton-card';
      itemsGrid.appendChild(s);
    }
  }

  function renderItems(items) {
    itemsGrid.setAttribute('aria-busy', 'false');
    itemsGrid.replaceChildren();

    if (!items.length) {
      itemsGrid.appendChild(
        feedState(
          'i-inbox',
          allItems.length ? 'Nothing matches that search.' : 'No items reported yet. Be the first.'
        )
      );
      return;
    }

    const frag = document.createDocumentFragment();
    items.forEach((item) => frag.appendChild(itemCard(item)));
    itemsGrid.appendChild(frag);
  }

  function applyFilter() {
    const q = searchInput.value.toLowerCase().trim();
    const filtered = !q
      ? allItems
      : allItems.filter((item) =>
          [item.item_name, item.location, item.type, item.unique_identifiers]
            .filter(Boolean)
            .some((field) => String(field).toLowerCase().includes(q))
        );

    renderItems(filtered);
    if (isMapView) populateMap(filtered);
  }

  async function fetchItems() {
    showSkeletons();
    try {
      const response = await fetch('/api/items');
      // An error response is an object, not an array. Passing that straight
      // into the renderer used to throw and leave the feed silently blank.
      if (!response.ok) throw new Error(`Feed responded ${response.status}`);
      const data = await response.json();
      if (!Array.isArray(data)) throw new Error('Unexpected feed shape');

      allItems = data;
      applyFilter();
    } catch (err) {
      console.error('Could not load items:', err);
      allItems = [];
      itemsGrid.setAttribute('aria-busy', 'false');
      itemsGrid.replaceChildren(
        feedState('i-alert', "We couldn't load recent items. Please refresh to try again.")
      );
    }
  }

  let filterTimer;
  searchInput.addEventListener('input', () => {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(applyFilter, 120);
  });

  /* ---------------------------------------------------------------- 5. map */

  const TILES = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
  const TILE_ATTR =
    '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
  const DEFAULT_VIEW = [20, 0];

  function ensureItemsMap() {
    if (itemsMap || typeof L === 'undefined') return itemsMap;
    itemsMap = L.map(itemsMapEl, { scrollWheelZoom: false }).setView(DEFAULT_VIEW, 2);
    L.tileLayer(TILES, { attribution: TILE_ATTR, maxZoom: 19 }).addTo(itemsMap);
    return itemsMap;
  }

  // Leaflet accepts an Element, which keeps the no-innerHTML rule intact.
  function popupFor(item) {
    const wrap = document.createElement('div');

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
      encodeURIComponent(`${Number(item.latitude)},${Number(item.longitude)}`);
    maps.textContent = 'Open in Google Maps';

    actions.append(maps, claimButton(item, 'btn--primary btn--sm'));
    wrap.append(title, metaLine('i-pin', item.location), actions);
    return wrap;
  }

  function populateMap(items) {
    const map = ensureItemsMap();
    if (!map) return;

    markers.forEach((m) => map.removeLayer(m));
    markers = [];

    items.forEach((item) => {
      if (item.latitude == null || item.longitude == null) return;
      const marker = L.marker([item.latitude, item.longitude]).addTo(map).bindPopup(popupFor(item));
      markers.push(marker);
    });

    if (markers.length) map.fitBounds(L.featureGroup(markers).getBounds(), { padding: [40, 40] });
  }

  toggleViewBtn.addEventListener('click', () => {
    isMapView = !isMapView;
    itemsGrid.hidden = isMapView;
    itemsMapEl.hidden = !isMapView;
    toggleViewBtn.setAttribute('aria-pressed', String(isMapView));
    toggleViewLabel.textContent = isMapView ? 'Grid view' : 'Map view';
    toggleViewBtn.querySelector('use').setAttribute('href', isMapView ? '#i-grid' : '#i-map');

    if (isMapView) {
      const map = ensureItemsMap();
      if (!map) {
        toast('Map could not load. Please try again.', 'error');
        return;
      }
      // Leaflet measures a hidden container as 0x0, so size it after reveal.
      requestAnimationFrame(() => {
        map.invalidateSize();
        applyFilter();
      });
    }
  });

  /* ---------------------------------------------------- 6. location picker */

  let pickerMap = null;
  let pickerMarker = null;

  function setPin(lat, lng) {
    $('latitude').value = lat;
    $('longitude').value = lng;
    const latlng = L.latLng(lat, lng);
    if (pickerMarker) pickerMarker.setLatLng(latlng);
    else pickerMarker = L.marker(latlng).addTo(pickerMap);
  }

  function initPicker() {
    if (typeof L === 'undefined') return;
    pickerMap = L.map('map-picker', { scrollWheelZoom: false }).setView(DEFAULT_VIEW, 2);
    L.tileLayer(TILES, { attribution: TILE_ATTR, maxZoom: 19 }).addTo(pickerMap);
    pickerMap.on('click', (e) => setPin(e.latlng.lat, e.latlng.lng));
  }

  // Geolocation runs only on an explicit click. Prompting on load asked for
  // permission before the user had a reason to grant it, and one dismissal
  // opts them out for good.
  const locateBtn = $('use-my-location');
  if (!navigator.geolocation) {
    locateBtn.hidden = true;
  } else {
    locateBtn.addEventListener('click', () => {
      locateBtn.disabled = true;
      navigator.geolocation.getCurrentPosition(
        ({ coords }) => {
          if (pickerMap) {
            pickerMap.setView([coords.latitude, coords.longitude], 15);
            setPin(coords.latitude, coords.longitude);
          }
          locateBtn.disabled = false;
        },
        (err) => {
          console.log('Geolocation unavailable:', err.message);
          toast('Could not get your location. Tap the map instead.', 'error');
          locateBtn.disabled = false;
        },
        { timeout: 8000, enableHighAccuracy: false }
      );
    });
  }

  /* --------------------------------------------------------- 7. file input */

  const fileInput = $('image');
  const fileDrop = $('file-drop');
  const fileName = $('file-name');
  const filePreview = $('file-preview');
  const MAX_BYTES = 4 * 1024 * 1024;

  fileInput.addEventListener('change', () => {
    const file = fileInput.files[0];
    if (!file) {
      fileDrop.classList.remove('has-file');
      fileName.textContent = 'Tap to take or choose a photo';
      return;
    }

    // Checked here as well as server-side so the person finds out before
    // waiting through an upload that is going to be rejected anyway.
    if (file.size > MAX_BYTES) {
      fileInput.value = '';
      fileDrop.classList.remove('has-file');
      markInvalid(fileInput, 'That photo is over 4 MB. Please choose a smaller one.');
      toast('That photo is too large (max 4 MB).', 'error');
      return;
    }

    clearInvalid(fileInput);
    fileDrop.classList.add('has-file');
    fileName.textContent = file.name;
    filePreview.src = URL.createObjectURL(file);
    filePreview.addEventListener('load', () => URL.revokeObjectURL(filePreview.src), { once: true });
  });

  /* ------------------------------------------------------- 8. report form */

  const reportForm = $('report-form');
  const reportStatus = $('report-status');
  const reportSubmit = $('report-submit');

  reportForm.addEventListener('input', (e) => clearInvalid(e.target));
  reportForm.addEventListener('change', (e) => clearInvalid(e.target));

  reportForm.addEventListener('submit', async (e) => {
    e.preventDefault();

    const checks = [
      [$('item_name'), (v) => v.trim().length >= 2, 'Please give the item a short name.'],
      [$('location'), (v) => v.trim().length >= 2, 'Please say roughly where it was.'],
      [
        $('date_found_lost'),
        (v) => Boolean(v) && new Date(v) <= new Date(),
        'Please pick a date that is not in the future.'
      ],
      [$('time_found_lost'), (v) => Boolean(v), 'Please pick a time.'],
      [$('contact_info'), isContact, 'Please enter a valid email address or phone number.'],
      [fileInput, () => fileInput.files.length > 0, 'A photo is required.']
    ];

    let firstBad = null;
    checks.forEach(([input, test, message]) => {
      if (test(input.value)) {
        clearInvalid(input);
      } else {
        markInvalid(input, message);
        if (!firstBad) firstBad = input;
      }
    });

    if (firstBad) {
      setStatus(reportStatus, 'Please fix the highlighted fields.', 'error');
      firstBad.focus();
      fieldOf(firstBad)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }

    reportSubmit.disabled = true;
    setStatus(reportStatus, 'Posting…', 'pending');

    try {
      const response = await fetch('/api/items', { method: 'POST', body: new FormData(reportForm) });
      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        setStatus(reportStatus, data.error || 'We could not post that. Please try again.', 'error');
        return;
      }

      reportForm.reset();
      fileDrop.classList.remove('has-file');
      fileName.textContent = 'Tap to take or choose a photo';
      if (pickerMarker && pickerMap) {
        pickerMap.removeLayer(pickerMarker);
        pickerMarker = null;
      }

      setStatus(
        reportStatus,
        data.confirmation_email_sent
          ? 'Posted. Check your email for the confirmation and your private link to close it later.'
          : 'Posted.',
        'success'
      );
      toast('Your item is now live.', 'success');
      fetchItems();
    } catch (err) {
      console.error('Report failed:', err);
      setStatus(reportStatus, 'Network error. Please try again.', 'error');
    } finally {
      reportSubmit.disabled = false;
    }
  });

  /* -------------------------------------------------------- 9. claim modal */

  const claimModal = $('claim-modal');
  const claimForm = $('claim-form');
  const claimStatus = $('claim-status');
  const claimSubmit = $('claim-submit');
  const claimMessage = $('claim-message');
  const claimContact = $('claim-contact');
  let lastFocused = null;

  function trapFocus(e) {
    if (e.key === 'Escape') {
      closeClaim();
      return;
    }
    if (e.key !== 'Tab') return;

    const focusable = [...claimModal.querySelectorAll('button, input, textarea, a[href]')].filter(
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

  function openClaim(id, name) {
    lastFocused = document.activeElement;
    claimForm.reset();
    $('claim-item-id').value = id;
    $('claim-item-name').textContent = name;
    setStatus(claimStatus, '', null);
    claimModal.classList.add('is-open');
    claimModal.removeAttribute('aria-hidden');
    document.body.style.overflow = 'hidden';
    claimMessage.focus();
    document.addEventListener('keydown', trapFocus);
  }

  function closeClaim() {
    if (!claimModal.classList.contains('is-open')) return;
    claimModal.classList.remove('is-open');
    claimModal.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
    document.removeEventListener('keydown', trapFocus);
    if (lastFocused) lastFocused.focus();
  }

  // One delegated listener: cards live in the grid, but Leaflet popups are
  // attached outside it.
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.claim-btn');
    if (btn) openClaim(btn.dataset.id, btn.dataset.item);
    if (e.target.closest('[data-close]') || e.target === claimModal) closeClaim();
  });

  claimForm.addEventListener('input', (e) => clearInvalid(e.target));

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

    claimSubmit.disabled = true;
    setStatus(claimStatus, 'Sending…', 'pending');

    try {
      const id = encodeURIComponent($('claim-item-id').value);
      const response = await fetch(`/api/items/${id}/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message, claimant_contact: contact })
      });
      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        setStatus(claimStatus, data.error || 'We could not send that. Please try again.', 'error');
        return;
      }

      setStatus(claimStatus, data.message, 'success');
      toast('Your message is on its way.', 'success');
      setTimeout(closeClaim, 2200);
    } catch (err) {
      console.error('Claim failed:', err);
      setStatus(claimStatus, 'Network error. Please try again.', 'error');
    } finally {
      claimSubmit.disabled = false;
    }
  });

  /* ------------------------------------------------------- 10. PWA install */

  const installBtn = $('install-prompt');
  let deferredPrompt = null;

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    installBtn.classList.add('is-visible');
  });

  installBtn.addEventListener('click', async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    deferredPrompt = null;
    installBtn.classList.remove('is-visible');
  });

  window.addEventListener('appinstalled', () => {
    installBtn.classList.remove('is-visible');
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

  initPicker();
  fetchItems();
})();
