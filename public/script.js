// Ensure all resources are loaded
window.addEventListener('load', () => {
    console.log('All resources loaded successfully');
});

document.addEventListener('DOMContentLoaded', () => {
    // --- Physics Engine ---
    const container = document.getElementById('physics-container');
    const floaters = document.querySelectorAll('.floater');

    // Randomize initial positions
    floaters.forEach(floater => {
        const x = Math.random() * window.innerWidth;
        const y = Math.random() * window.innerHeight;
        floater.style.left = `${x}px`;
        floater.style.top = `${y}px`;
    });

    // Mouse/Touch Interaction
    document.addEventListener('mousemove', (e) => {
        repelFloaters(e.clientX, e.clientY);
    });

    document.addEventListener('touchmove', (e) => {
        const touch = e.touches[0];
        repelFloaters(touch.clientX, touch.clientY);
    });

    function repelFloaters(cursorX, cursorY) {
        floaters.forEach(floater => {
            const rect = floater.getBoundingClientRect();
            const floaterX = rect.left + rect.width / 2;
            const floaterY = rect.top + rect.height / 2;

            const dist = Math.hypot(cursorX - floaterX, cursorY - floaterY);
            const maxDist = 200; // Interaction radius

            if (dist < maxDist) {
                const angle = Math.atan2(floaterY - cursorY, floaterX - cursorX);
                const force = (maxDist - dist) / maxDist;
                const moveX = Math.cos(angle) * force * 50;
                const moveY = Math.sin(angle) * force * 50;

                floater.style.transform = `translate(${moveX}px, ${moveY}px)`;
            } else {
                floater.style.transform = '';
            }
        });
    }

    // --- API Integration ---
    const PLACEHOLDER_IMAGE =
        'data:image/svg+xml;charset=UTF-8,' +
        encodeURIComponent(
            '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200" role="img">' +
            '<rect width="300" height="200" fill="#334155"/>' +
            '<text x="50%" y="50%" dominant-baseline="middle" text-anchor="middle" ' +
            'font-family="sans-serif" font-size="20" fill="#94a3b8">No photo</text></svg>'
        );

    const reportForm = document.getElementById('report-form');
    const itemsGrid = document.getElementById('items-grid');
    const notificationArea = document.getElementById('notification-area');
    const searchInput = document.getElementById('item-search');
    const itemsMapContainer = document.getElementById('items-map');
    const toggleMapBtn = document.getElementById('toggle-map-view');
    let allItems = [];
    let pickerMap, itemsMap;
    let pickerMarker;
    let itemMarkers = [];

    // Initialize Maps
    function initMapPicker() {
        // Default to New York or user's location if possible
        const defaultLat = 40.7128;
        const defaultLng = -74.0060;

        pickerMap = L.map('map-picker').setView([defaultLat, defaultLng], 13);

        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
            maxZoom: 19
        }).addTo(pickerMap);

        // Handle map clicks
        pickerMap.on('click', function (e) {
            const lat = e.latlng.lat;
            const lng = e.latlng.lng;

            if (pickerMarker) {
                pickerMarker.setLatLng(e.latlng);
            } else {
                pickerMarker = L.marker(e.latlng).addTo(pickerMap);
            }

            document.getElementById('latitude').value = lat;
            document.getElementById('longitude').value = lng;

            // Reverse Geocoding (Optional: Fetch address from lat/lng)
            // For now, we just rely on user input for text location, but this sets the precise pin.
        });

        // Geolocation is requested only on an explicit click. Firing it on
        // page load prompted for permission before the user had any reason to
        // grant it, and a single dismissal opts them out permanently.
        const locateBtn = document.getElementById('use-my-location');
        if (locateBtn) {
            if (!navigator.geolocation) {
                locateBtn.hidden = true;
            } else {
                locateBtn.addEventListener('click', () => {
                    locateBtn.disabled = true;
                    locateBtn.textContent = 'Locating...';
                    navigator.geolocation.getCurrentPosition(
                        position => {
                            const { latitude, longitude } = position.coords;
                            pickerMap.setView([latitude, longitude], 15);
                            const latlng = L.latLng(latitude, longitude);
                            if (pickerMarker) pickerMarker.setLatLng(latlng);
                            else pickerMarker = L.marker(latlng).addTo(pickerMap);
                            document.getElementById('latitude').value = latitude;
                            document.getElementById('longitude').value = longitude;
                            resetLocateBtn();
                        },
                        error => {
                            console.log('Geolocation error:', error.message);
                            showNotification('Could not get your location. Tap the map instead.', 'error');
                            resetLocateBtn();
                        },
                        { timeout: 8000, enableHighAccuracy: false }
                    );
                });
            }
        }

        function resetLocateBtn() {
            const btn = document.getElementById('use-my-location');
            if (!btn) return;
            btn.disabled = false;
            btn.textContent = 'Use my location';
        }
    }

    function initItemsMap() {
        itemsMap = L.map('items-map').setView([40.7128, -74.0060], 13);

        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
            maxZoom: 19
        }).addTo(itemsMap);
    }

    // Toggle Map View
    let isMapView = false;
    toggleMapBtn.addEventListener('click', () => {
        isMapView = !isMapView;
        if (isMapView) {
            itemsGrid.style.display = 'none';
            itemsMapContainer.style.display = 'block';
            toggleMapBtn.innerHTML = '<i class="fas fa-th-large"></i> Toggle Grid View';
            setTimeout(() => {
                itemsMap.invalidateSize(); // Fix rendering issues
                populateItemsMap(allItems);
            }, 100);
        } else {
            itemsGrid.style.display = 'grid';
            itemsMapContainer.style.display = 'none';
            toggleMapBtn.innerHTML = '<i class="fas fa-map-marked-alt"></i> Toggle Map View';
        }
    });

    function populateItemsMap(items) {
        // Clear existing markers
        itemMarkers.forEach(marker => itemsMap.removeLayer(marker));
        itemMarkers = [];

        items.forEach(item => {
            if (item.latitude && item.longitude) {
                const marker = L.marker([item.latitude, item.longitude])
                    .addTo(itemsMap)
                    .bindPopup(buildPopup(item));
                itemMarkers.push(marker);
            }
        });

        // Leaflet accepts an Element for popup content, which lets us keep the
        // same no-innerHTML rule the cards follow.
        function buildPopup(item) {
            const wrap = document.createElement('div');
            wrap.className = 'map-popup-content';

            const title = document.createElement('h3');
            title.textContent = item.item_name;

            const actions = document.createElement('div');
            actions.className = 'popup-actions';

            const maps = document.createElement('a');
            maps.className = 'btn secondary';
            maps.target = '_blank';
            maps.rel = 'noopener noreferrer';
            const q = `${Number(item.latitude)},${Number(item.longitude)}`;
            maps.href = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`;
            maps.textContent = 'Open in Google Maps';

            const claim = document.createElement('button');
            claim.type = 'button';
            claim.className = 'btn primary claim-btn';
            claim.dataset.id = item.id;
            claim.dataset.item = item.item_name;
            claim.textContent = item.type === 'FOUND' ? 'This is mine' : 'I found this';

            actions.append(maps, claim);
            wrap.append(
                title,
                iconLine('fas fa-map-marker-alt', item.location),
                iconLine('far fa-calendar-alt', formatDate(item.date_found_lost)),
                actions
            );
            return wrap;
        }

        // Fit bounds if markers exist
        if (itemMarkers.length > 0) {
            const group = new L.featureGroup(itemMarkers);
            itemsMap.fitBounds(group.getBounds());
        }
    }

    // One delegated listener covers both the grid and Leaflet popups, which
    // live outside the grid subtree.
    document.addEventListener('click', (e) => {
        const btn = e.target.closest('.claim-btn');
        if (btn) openClaimModal(btn.dataset.id, btn.dataset.item);
    });

    // Fetch and Display Items
    async function fetchItems() {
        try {
            const response = await fetch('/api/items');
            // An error response is a JSON object, not an array. Feeding that
            // straight into renderItems threw "items.map is not a function"
            // and left the feed blank with no explanation.
            if (!response.ok) throw new Error(`Feed responded ${response.status}`);

            const data = await response.json();
            if (!Array.isArray(data)) throw new Error('Feed returned an unexpected shape');

            allItems = data;
            renderItems(allItems);
            if (isMapView) populateItemsMap(allItems);
        } catch (error) {
            console.error('Error fetching items:', error);
            allItems = [];
            itemsGrid.replaceChildren(
                emptyState("We couldn't load recent items just now. Please refresh to try again.")
            );
        }
    }

    // Search Functionality
    searchInput.addEventListener('input', (e) => {
        const query = e.target.value.toLowerCase().trim();

        if (!query) {
            renderItems(allItems);
            if (isMapView) populateItemsMap(allItems);
            return;
        }

        const filteredItems = allItems.filter(item => {
            // Approximate match logic: check name, location, and type
            return (
                item.item_name.toLowerCase().includes(query) ||
                item.location.toLowerCase().includes(query) ||
                item.type.toLowerCase().includes(query) ||
                (item.unique_identifiers && item.unique_identifiers.toLowerCase().includes(query))
            );
        });

        renderItems(filteredItems);
        if (isMapView) populateItemsMap(filteredItems);
    });

    function renderItems(items) {
        itemsGrid.replaceChildren();

        if (!items.length) {
            itemsGrid.appendChild(emptyState('No items match your search.'));
            return;
        }

        // Built with DOM APIs rather than an innerHTML template: every field
        // below is attacker-supplied, and string interpolation here was a
        // stored-XSS hole that executed for every visitor.
        const fragment = document.createDocumentFragment();

        items.forEach(item => {
            const card = document.createElement('article');
            card.className = 'item-card';

            const img = document.createElement('img');
            img.className = 'item-image';
            img.src = item.image_url || PLACEHOLDER_IMAGE;
            img.alt = item.item_name ? `Photo of ${item.item_name}` : 'No photo provided';
            img.loading = 'lazy';
            img.width = 300;
            img.height = 200;
            img.addEventListener('error', () => { img.src = PLACEHOLDER_IMAGE; }, { once: true });

            const details = document.createElement('div');
            details.className = 'item-details';

            const tag = document.createElement('span');
            tag.className = `item-tag tag-${item.type === 'FOUND' ? 'FOUND' : 'LOST'}`;
            tag.textContent = item.type;

            const title = document.createElement('h3');
            title.textContent = item.item_name;

            const claimBtn = document.createElement('button');
            claimBtn.type = 'button';
            claimBtn.className = 'btn secondary claim-btn';
            claimBtn.dataset.id = item.id;
            claimBtn.dataset.item = item.item_name;
            claimBtn.textContent = item.type === 'FOUND' ? 'This is mine' : 'I found this';

            details.append(
                tag,
                title,
                iconLine('fas fa-map-marker-alt', item.location),
                iconLine('far fa-clock', `${formatDate(item.date_found_lost)} at ${formatTime(item.time_found_lost)}`),
                claimBtn
            );

            card.append(img, details);
            fragment.appendChild(card);
        });

        itemsGrid.appendChild(fragment);
    }

    /** <p><i class="..."></i> text</p> with the text set safely. */
    function iconLine(iconClass, text) {
        const p = document.createElement('p');
        const icon = document.createElement('i');
        icon.className = iconClass;
        icon.setAttribute('aria-hidden', 'true');
        p.append(icon, ' ', document.createTextNode(text == null ? '' : String(text)));
        return p;
    }

    function emptyState(message) {
        const p = document.createElement('p');
        p.className = 'empty-state';
        p.textContent = message;
        return p;
    }

    function formatDate(value) {
        const d = new Date(value);
        return Number.isNaN(d.getTime()) ? String(value ?? '') : d.toLocaleDateString();
    }

    function formatTime(value) {
        return typeof value === 'string' ? value.slice(0, 5) : '';
    }

    // --- Claim Modal (privacy relay) ---
    // The reporter's contact details are never sent to the browser. The
    // claimant writes a message here, the server forwards it by email, and
    // only the reporter learns who to reply to.
    const claimModal = document.getElementById('claim-modal');
    const claimForm = document.getElementById('claim-form');
    const claimItemName = document.getElementById('claim-item-name');
    const claimItemId = document.getElementById('claim-item-id');
    const claimSubmitBtn = document.getElementById('claim-submit');
    const claimStatus = document.getElementById('claim-status');
    let lastFocused = null;

    function openClaimModal(id, itemName) {
        lastFocused = document.activeElement;
        claimItemId.value = id;
        claimItemName.textContent = itemName;
        claimStatus.textContent = '';
        claimStatus.className = 'claim-status';
        claimForm.reset();
        claimItemId.value = id;
        claimModal.classList.add('active');
        claimModal.removeAttribute('aria-hidden');
        claimModal.querySelector('#claim-message').focus();
        document.addEventListener('keydown', onModalKeydown);
    }

    function closeClaimModal() {
        claimModal.classList.remove('active');
        claimModal.setAttribute('aria-hidden', 'true');
        document.removeEventListener('keydown', onModalKeydown);
        if (lastFocused) lastFocused.focus();
    }

    function onModalKeydown(e) {
        if (e.key === 'Escape') return closeClaimModal();
        if (e.key !== 'Tab') return;
        // Trap focus inside the dialog while it is open.
        const focusable = claimModal.querySelectorAll('button, input, textarea, a[href]');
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

    claimModal.querySelector('.modal-close').addEventListener('click', closeClaimModal);
    claimModal.addEventListener('click', (e) => {
        if (e.target === claimModal) closeClaimModal();
    });

    claimForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const message = document.getElementById('claim-message').value.trim();
        const claimant_contact = document.getElementById('claim-contact').value.trim();

        if (message.length < 10) {
            return setClaimStatus('Please describe the item in at least 10 characters.', 'error');
        }
        if (!claimant_contact) {
            return setClaimStatus('We need a way to pass on to the finder.', 'error');
        }

        claimSubmitBtn.disabled = true;
        setClaimStatus('Sending...', 'pending');

        try {
            const response = await fetch(`/api/items/${encodeURIComponent(claimItemId.value)}/claim`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ message, claimant_contact })
            });
            const data = await response.json().catch(() => ({}));

            if (!response.ok) {
                return setClaimStatus(data.error || 'We could not send that. Please try again.', 'error');
            }
            setClaimStatus(data.message, 'success');
            showNotification('Your message is on its way.', 'success');
            setTimeout(closeClaimModal, 2200);
        } catch (err) {
            console.error('Claim failed:', err);
            setClaimStatus('Network error. Please try again.', 'error');
        } finally {
            claimSubmitBtn.disabled = false;
        }
    });

    function setClaimStatus(text, kind) {
        claimStatus.textContent = text;
        claimStatus.className = `claim-status ${kind}`;
    }

    // --- File Upload UI ---
    const fileInput = document.getElementById('image');
    const fileNameDisplay = document.getElementById('file-name');

    fileInput.addEventListener('change', (e) => {
        if (fileInput.files.length > 0) {
            fileNameDisplay.textContent = fileInput.files[0].name;
            fileInput.parentElement.classList.remove('input-error');
        } else {
            fileNameDisplay.textContent = 'Tap to Capture or Upload Image';
        }
    });

    // --- Form Validation & Submission ---
    reportForm.addEventListener('submit', async (e) => {
        e.preventDefault();

        // Manual Validation
        let isValid = true;
        const requiredInputs = reportForm.querySelectorAll('[required]');

        requiredInputs.forEach(input => {
            if (!input.value) {
                isValid = false;
                if (input.type === 'file') {
                    input.parentElement.classList.add('input-error');
                } else {
                    input.classList.add('input-error');
                }
            } else {
                if (input.type === 'file') {
                    input.parentElement.classList.remove('input-error');
                } else {
                    input.classList.remove('input-error');
                }
            }
        });

        if (!isValid) {
            // Shake animation or focus first error
            const firstError = reportForm.querySelector('.input-error');
            if (firstError) {
                firstError.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
            return;
        }

        const formData = new FormData(reportForm);

        try {
            const response = await fetch('/api/items', {
                method: 'POST',
                body: formData
            });

            if (response.ok) {
                // alert('Item reported successfully!');
                reportForm.reset();
                fileNameDisplay.textContent = 'Tap to Capture or Upload Image';

                // Reset time picker display
                document.getElementById('time-display').value = '';
                document.getElementById('time_found_lost').value = '';

                // Remove all error styles
                requiredInputs.forEach(input => {
                    input.classList.remove('input-error');
                    if (input.parentElement.classList.contains('file-upload-wrapper')) {
                        input.parentElement.classList.remove('input-error');
                    }
                });

                fetchItems(); // Refresh grid
                showNotification('Report submitted successfully!', 'success');
            } else {
                const errorData = await response.json();
                showNotification('Failed to report item: ' + (errorData.error || 'Unknown error'), 'error');
            }
        } catch (error) {
            console.error('Error reporting item:', error);
            showNotification('Error reporting item. Please try again.', 'error');
        }
    });

    // Clear errors on input
    const inputs = reportForm.querySelectorAll('input, select, textarea');
    inputs.forEach(input => {
        input.addEventListener('input', () => {
            input.classList.remove('input-error');
        });
        input.addEventListener('change', () => {
            input.classList.remove('input-error');
        });
    });

    // --- Notifications ---
    function playNotificationSound(type) {
        if (audioCtx.state === 'suspended') {
            audioCtx.resume();
        }
        const oscillator = audioCtx.createOscillator();
        const gainNode = audioCtx.createGain();

        oscillator.type = 'sine';

        if (type === 'success') {
            oscillator.frequency.setValueAtTime(500, audioCtx.currentTime);
            oscillator.frequency.exponentialRampToValueAtTime(1000, audioCtx.currentTime + 0.1);
        } else if (type === 'error') {
            oscillator.frequency.setValueAtTime(300, audioCtx.currentTime);
            oscillator.frequency.linearRampToValueAtTime(100, audioCtx.currentTime + 0.2);
            oscillator.type = 'sawtooth';
        } else {
            oscillator.frequency.setValueAtTime(400, audioCtx.currentTime);
            oscillator.frequency.exponentialRampToValueAtTime(600, audioCtx.currentTime + 0.1);
        }

        gainNode.gain.setValueAtTime(0.1, audioCtx.currentTime);
        gainNode.gain.exponentialRampToValueAtTime(0.01, audioCtx.currentTime + 0.3);

        oscillator.connect(gainNode);
        gainNode.connect(audioCtx.destination);

        oscillator.start();
        oscillator.stop(audioCtx.currentTime + 0.3);
    }

    function showNotification(message, type = 'info', duration = 5000) {
        playNotificationSound(type);

        const notif = document.createElement('div');
        notif.className = `notification ${type}`;

        let iconClass = 'fa-info-circle';
        let title = 'Info';
        if (type === 'success') { iconClass = 'fa-check-circle'; title = 'Success'; }
        if (type === 'error') { iconClass = 'fa-exclamation-circle'; title = 'Error'; }

        notif.innerHTML = `
            <div class="notification-icon"><i class="fas ${iconClass}"></i></div>
            <div class="notification-content">
                <div class="notification-title">${title}</div>
                <div class="notification-message">${message}</div>
            </div>
            <button class="notification-close"><i class="fas fa-times"></i></button>
            <div class="notification-progress" style="animation-duration: ${duration}ms"></div>
        `;

        // Close button logic
        const closeBtn = notif.querySelector('.notification-close');
        closeBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            hideNotification(notif);
        });

        // Click to dismiss
        notif.addEventListener('click', () => {
            hideNotification(notif);
        });

        notificationArea.appendChild(notif);

        // Auto dismiss
        const timeout = setTimeout(() => {
            hideNotification(notif);
        }, duration);

        // Pause on hover (optional enhancement, requires more complex logic for progress bar)
    }

    function hideNotification(notif) {
        notif.classList.add('hiding');
        notif.addEventListener('animationend', () => {
            notif.remove();
        });
    }


    // --- Audio Context for Scroll Sound ---
    const audioCtx = new (window.AudioContext || window.webkitAudioContext)();

    function playTick(type = 'default') {
        if (audioCtx.state === 'suspended') {
            audioCtx.resume();
        }
        const oscillator = audioCtx.createOscillator();
        const gainNode = audioCtx.createGain();

        oscillator.type = 'sine';

        // Different tones for hours vs minutes
        if (type === 'hour') {
            // Lower, warmer tone for hours
            oscillator.frequency.setValueAtTime(600, audioCtx.currentTime);
            oscillator.frequency.exponentialRampToValueAtTime(200, audioCtx.currentTime + 0.06);
            gainNode.gain.setValueAtTime(0.12, audioCtx.currentTime);
            gainNode.gain.exponentialRampToValueAtTime(0.01, audioCtx.currentTime + 0.06);
        } else if (type === 'minute') {
            // Higher, crisper tone for minutes
            oscillator.frequency.setValueAtTime(900, audioCtx.currentTime);
            oscillator.frequency.exponentialRampToValueAtTime(300, audioCtx.currentTime + 0.05);
            gainNode.gain.setValueAtTime(0.1, audioCtx.currentTime);
            gainNode.gain.exponentialRampToValueAtTime(0.01, audioCtx.currentTime + 0.05);
        } else {
            // Default tick sound
            oscillator.frequency.setValueAtTime(800, audioCtx.currentTime);
            oscillator.frequency.exponentialRampToValueAtTime(100, audioCtx.currentTime + 0.05);
            gainNode.gain.setValueAtTime(0.1, audioCtx.currentTime);
            gainNode.gain.exponentialRampToValueAtTime(0.01, audioCtx.currentTime + 0.05);
        }

        oscillator.connect(gainNode);
        gainNode.connect(audioCtx.destination);

        oscillator.start();
        oscillator.stop(audioCtx.currentTime + 0.1);
    }

    // --- Custom Time Picker Logic ---
    const hourScroll = document.getElementById('hour-scroll');
    const minuteScroll = document.getElementById('minute-scroll');
    const timeInput = document.getElementById('time_found_lost');
    const timeDisplay = document.getElementById('time-display');
    const timePickerContainer = document.querySelector('.time-picker-container');

    let lastHourIndex = -1;
    let lastMinuteIndex = -1;

    // Toggle Picker
    timeDisplay.addEventListener('click', (e) => {
        e.stopPropagation();
        const wasActive = timePickerContainer.classList.contains('active');
        timePickerContainer.classList.toggle('active');

        if (!wasActive) {
            // Picker is opening, set scroll position
            setTimeout(() => {
                // Default to 12:00 if not set, or parse current value
                let [h, m] = timeInput.value.split(':').map(Number);
                if (isNaN(h)) h = 12;
                if (isNaN(m)) m = 0;

                hourScroll.scrollTop = h * 40;
                minuteScroll.scrollTop = m * 40;
                updateTimeInput();
            }, 50); // Small delay to allow display:flex to apply
        }
    });

    // Close Picker on Outside Click
    document.addEventListener('click', (e) => {
        if (!timePickerContainer.contains(e.target) && e.target !== timeDisplay) {
            timePickerContainer.classList.remove('active');
        }
    });

    function populateTimePicker() {
        // ... (existing code) ...
        // Padding for top
        hourScroll.innerHTML = '<div class="time-item"></div>';
        minuteScroll.innerHTML = '<div class="time-item"></div>';

        // Hours 00-23
        for (let i = 0; i < 24; i++) {
            const div = document.createElement('div');
            div.className = 'time-item';
            div.textContent = i.toString().padStart(2, '0');
            div.dataset.value = i.toString().padStart(2, '0');
            hourScroll.appendChild(div);
        }

        // Minutes 00-59
        for (let i = 0; i < 60; i++) {
            const div = document.createElement('div');
            div.className = 'time-item';
            div.textContent = i.toString().padStart(2, '0');
            div.dataset.value = i.toString().padStart(2, '0');
            minuteScroll.appendChild(div);
        }

        // Padding for bottom
        hourScroll.appendChild(document.createElement('div'));
        hourScroll.lastChild.className = 'time-item';
        minuteScroll.appendChild(document.createElement('div'));
        minuteScroll.lastChild.className = 'time-item';
    }

    function updateTimeInput() {
        const itemHeight = 40; // Match CSS height

        // Calculate selected index based on scroll position
        const hourIndex = Math.round(hourScroll.scrollTop / itemHeight);
        const minuteIndex = Math.round(minuteScroll.scrollTop / itemHeight);

        // Play sound if index changed with different tones for hours vs minutes
        if (hourIndex !== lastHourIndex) {
            if (lastHourIndex !== -1) {
                playTick('hour'); // Lower tone for hours
            }
            lastHourIndex = hourIndex;
        }

        if (minuteIndex !== lastMinuteIndex) {
            if (lastMinuteIndex !== -1) {
                playTick('minute'); // Higher tone for minutes
            }
            lastMinuteIndex = minuteIndex;
        }

        // Get the actual elements (index + 1 because of top padding)
        const hourItems = hourScroll.querySelectorAll('.time-item');
        const minuteItems = minuteScroll.querySelectorAll('.time-item');

        // Remove active class from all
        hourItems.forEach(item => item.classList.remove('active'));
        minuteItems.forEach(item => item.classList.remove('active'));

        // Add active class to selected (safeguard bounds)
        if (hourItems[hourIndex + 1]) hourItems[hourIndex + 1].classList.add('active');
        if (minuteItems[minuteIndex + 1]) minuteItems[minuteIndex + 1].classList.add('active');

        // Update hidden input and display
        const validHour = Math.max(0, Math.min(23, hourIndex)).toString().padStart(2, '0');
        const validMinute = Math.max(0, Math.min(59, minuteIndex)).toString().padStart(2, '0');
        const timeString = `${validHour}:${validMinute}`;

        timeInput.value = timeString;
        timeDisplay.value = timeString;
    }

    // Debounce scroll event for performance
    let scrollTimeout;
    function handleScroll() {
        // Immediate update for responsiveness and sound
        updateTimeInput();
    }

    hourScroll.addEventListener('scroll', handleScroll);
    minuteScroll.addEventListener('scroll', handleScroll);

    // Initialize
    populateTimePicker();

    // Fix Map Initialization
    setTimeout(() => {
        try {
            if (typeof L === 'undefined') {
                throw new Error('Leaflet library not loaded');
            }

            if (!pickerMap) {
                initMapPicker();
            }
            if (pickerMap) {
                pickerMap.invalidateSize();
            }
        } catch (error) {
            console.error('Map initialization error:', error);
            showNotification('Map failed to load: ' + error.message, 'error');
        }
    }, 1000); // Increased timeout to ensure rendering

    initItemsMap();

    // Initialize Flatpickr (Calendar)
    flatpickr("#date_found_lost", {
        theme: "dark",
        dateFormat: "Y-m-d",
        maxDate: "today", // Restrict future dates
        disableMobile: "true", // Force custom UI on mobile
        onChange: function (selectedDates, dateStr, instance) {
            // Optional: Add sound or effect here too
        }
    });

    // Initial Load
    fetchItems();

    // --- PWA Install Prompt ---
    let deferredPrompt;
    const installButton = document.createElement('button');
    installButton.id = 'pwa-install-btn';
    installButton.className = 'pwa-install-button';
    installButton.innerHTML = `
        <i class="fas fa-download"></i>
        <span>Install App</span>
    `;
    installButton.style.display = 'none';
    document.body.appendChild(installButton);

    // Listen for the beforeinstallprompt event
    window.addEventListener('beforeinstallprompt', (e) => {
        // Prevent the mini-infobar from appearing on mobile
        e.preventDefault();
        // Stash the event so it can be triggered later
        deferredPrompt = e;
        // Show the install button
        installButton.style.display = 'flex';
        console.log('PWA install prompt is ready');
    });

    // Handle install button click
    installButton.addEventListener('click', async () => {
        if (!deferredPrompt) {
            return;
        }
        // Show the install prompt
        deferredPrompt.prompt();
        // Wait for the user to respond to the prompt
        const { outcome } = await deferredPrompt.userChoice;
        console.log(`User response to the install prompt: ${outcome}`);
        // Clear the deferredPrompt for next time
        deferredPrompt = null;
        // Hide the install button
        installButton.style.display = 'none';
    });

    // Hide install button after successful installation
    window.addEventListener('appinstalled', () => {
        console.log('PWA was installed successfully');
        installButton.style.display = 'none';
        deferredPrompt = null;
        showNotification('App installed successfully!', 'success');
    });
});
