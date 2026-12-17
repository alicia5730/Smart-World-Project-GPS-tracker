/* RM Verkeerstechniek live data adapter.
 * Functionele update van het bestaande dashboard zonder CSS/HTML-layoutwijzigingen.
 * Haalt een beveiligde SQLite-snapshot op; SSE meldt wanneer er nieuwe data is.
 * Map markers worden per tracker bijgewerkt, nooit alle markers wissen op een event.
 */
(function () {
  'use strict';

  STATUS_META.unassigned = {
    label: 'Project niet gekoppeld', color: '#64748b', priority: 5
  };

  const markerById = new Map();
  const addressCache = new Map();
  const addressPending = new Map();
  let events = null;
  let fallbackTimer = null;
  let refreshing = false;
  let refreshRequested = false;
  let initialized = false;
  let firstMapFocus = true;
  let lastDataDigest = null;

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[ch];
    });
  }

  function numeric(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function coords(t) {
    return t && Number.isFinite(t.lat) && Number.isFinite(t.lon) &&
      Math.abs(t.lat) <= 90 && Math.abs(t.lon) <= 180 &&
      !(t.lat === 0 && t.lon === 0);
  }

  function dateLabel(raw) {
    if (!raw || Number.isNaN(Date.parse(raw))) return 'Onbekend';
    return formatDateTime(raw);
  }

  function batteryLabel(t) {
    if (Number.isFinite(t.batterijPct)) return t.batterijPct + '%';
    return 'Onbekend';
  }

  function gpsTime(t) {
    if (t.laatsteGpsFix && !Number.isNaN(Date.parse(t.laatsteGpsFix)))
      return t.laatsteGpsFix;
    const valid = (t.history || []).filter(function (h) {
      return coords(h) && h.tijd && !Number.isNaN(Date.parse(h.tijd));
    });
    valid.sort(function (a, b) { return Date.parse(b.tijd) - Date.parse(a.tijd); });
    return valid.length ? valid[0].tijd : null;
  }

  function normalize(t) {
    const item = {
      id: String(t.id || t.devEui || ''),
      devEui: String(t.devEui || ''),
      materiaal: String(t.materiaal || 'Niet gekoppeld'),
      type: String(t.type || 'Onbekend'),
      bordcode: String(t.bordcode || ''),
      notes: String(t.notes || ''),
      registered: Boolean(t.registered),
      project: String(t.project || ''),
      locatieNaam: String(t.locatieNaam || 'Geen melding'),
      lat: numeric(t.lat),
      lon: numeric(t.lon),
      laatstBijgewerkt: t.laatstBijgewerkt || null,
      laatsteGpsFix: t.laatsteGpsFix || null,
      batterijPct: numeric(t.batterijPct),
      batterijSpanning: numeric(t.batterijSpanning)
    };
    item.history = (Array.isArray(t.history) ? t.history : []).filter(function (h) {
      return h && Number.isFinite(Number(h.lat)) && Number.isFinite(Number(h.lon)) &&
        !(Number(h.lat) === 0 && Number(h.lon) === 0);
    }).map(function (h) {
      return { tijd: h.tijd, plaats: h.plaats || 'GPS via TTN',
        lat: Number(h.lat), lon: Number(h.lon) };
    });
    return evaluateTrackerStatus(item);
  }

  // De originele code gaf ongekoppelde projecten groen en onbekende batterijen 100%.
  evaluateTrackerStatus = function (t, referenceNowMs) {
    const now = referenceNowMs || Date.now();
    const project = PROJECTS[t.project];
    const contact = t.laatstBijgewerkt ? Date.parse(t.laatstBijgewerkt) : NaN;
    const offline = !Number.isFinite(contact) || now - contact > 24 * 3600000;
    t.afstandKm = null;

    if (project && coords(t) && Number.isFinite(project.lat) &&
        Number.isFinite(project.lon)) {
      t.afstandKm = haversineKm(project.lat, project.lon, t.lat, t.lon);
      if (t.afstandKm > project.radiusKm) {
        t.status = 'moved';
        t.melding = 'Afwijkende locatie: ' + t.afstandKm.toFixed(1) +
          ' km van project ' + t.project + '.';
        return t;
      }
    }
    if (offline) {
      t.status = 'offline';
      t.melding = 'Al langer dan 24 uur geen bericht via TTN ontvangen.';
      return t;
    }
    if (Number.isFinite(t.batterijPct) && t.batterijPct < 20) {
      t.status = 'low_battery';
      t.melding = 'Batterij bijna leeg (' + t.batterijPct + '%).';
      return t;
    }
    if (!project || t.afstandKm === null) {
      t.status = 'unassigned';
      t.melding = 'Tracker actief, maar project of geldige GPS-locatie ontbreekt.';
      return t;
    }
    t.status = 'ok';
    t.melding = 'Binnen projectzone ' + t.project + ' (' +
      t.afstandKm.toFixed(1) + ' km).';
    return t;
  };

  function showPopup(t) {
    const meta = STATUS_META[t.status] || STATUS_META.unassigned;
    return '<strong>' + esc(t.materiaal) + '</strong> — ' + esc(t.project) +
      '<div>' + esc(t.locatieNaam) + '</div>' +
      '<div>Lat: ' + t.lat.toFixed(6) + ', Lon: ' + t.lon.toFixed(6) + '</div>' +
      '<div>Laatste GPS: ' + esc(dateLabel(gpsTime(t))) + '</div>' +
      '<div>Laatste TTN-contact: ' + esc(dateLabel(t.laatstBijgewerkt)) + '</div>' +
      '<div>Status: ' + esc(meta.label) + '</div>' +
      '<div>Batterij: ' + esc(batteryLabel(t)) + '</div>';
  }

  // In plaats van clusterGroup.clearLayers: alleen gewijzigde markers verplaatsen.
  renderMap = function (list) {
    const wanted = new Set();

    for (const t of list) {
      if (!coords(t)) continue;
      wanted.add(t.id);
      let marker = markerById.get(t.id);
      if (!marker) {
        marker = L.marker([t.lat, t.lon], {
          icon: createMaterialDivIcon(t, t.id === selectedId)
        });
        marker._rmIconKey = t.status + ':' + (t.id === selectedId);
        marker.on('click', function () {
          selectedId = t.id;
          const current = trackers.find(function (x) { return x.id === t.id; });
          if (current && coords(current)) marker.bindPopup(showPopup(current)).openPopup();
          renderDetail();
          renderHistoryOnMap();
          renderTablePage(currentFiltered);
        });
        markerById.set(t.id, marker);
        clusterGroup.addLayer(marker);
      } else {
        const old = marker.getLatLng();
        const moved = Math.abs(old.lat - t.lat) > 0.0000005 ||
          Math.abs(old.lng - t.lon) > 0.0000005;
        if (moved) {
          clusterGroup.removeLayer(marker);
          marker.setLatLng([t.lat, t.lon]);
          clusterGroup.addLayer(marker);
        }
        const key = t.status + ':' + (t.id === selectedId);
        if (key !== marker._rmIconKey) {
          marker.setIcon(createMaterialDivIcon(t, t.id === selectedId));
          marker._rmIconKey = key;
        }
        if (marker.isPopupOpen()) marker.setPopupContent(showPopup(t));
      }
    }
    for (const [id, marker] of markerById.entries()) {
      if (!wanted.has(id)) {
        clusterGroup.removeLayer(marker);
        markerById.delete(id);
      }
    }
  };

  renderHistoryOnMap = function () {
    historyLayer.clearLayers();
    const t = trackers.find(function (row) { return row.id === selectedId; });
    if (!t) return;
    const history = (t.history || []).filter(coords).slice().sort(function (a,b) {
      return Date.parse(a.tijd) - Date.parse(b.tijd);
    });
    if (history.length < 2) return;
    const points = history.map(function (h) { return [h.lat, h.lon]; });
    L.polyline(points, { color: '#0f4c81', weight: 3, dashArray: '6 6', opacity: .85 })
      .addTo(historyLayer);
    history.forEach(function (h, index) {
      L.circleMarker([h.lat, h.lon], {
        radius: index === history.length - 1 ? 7 : 4.5,
        color: '#0f4c81', weight: 2,
        fillColor: index === history.length - 1 ? '#dc2626' : '#ffffff',
        fillOpacity: 1
      }).bindTooltip(esc(dateLabel(h.tijd) + ' — ' +
        h.lat.toFixed(6) + ', ' + h.lon.toFixed(6))).addTo(historyLayer);
    });
  };

  function addressKey(lat, lon) {
    return lat.toFixed(5) + ',' + lon.toFixed(5);
  }

  async function lookupAddress(t) {
    if (!coords(t)) return 'Nog geen geldige GPS-positie';
    const key = addressKey(t.lat, t.lon);
    if (addressCache.has(key)) return addressCache.get(key);
    if (addressPending.has(key)) return addressPending.get(key);
    const promise = (async function () {
      try {
        const url = new URL('https://api.pdok.nl/bzk/locatieserver/search/v3_1/reverse');
        url.searchParams.set('lat', String(t.lat));
        url.searchParams.set('lon', String(t.lon));
        url.searchParams.set('type', 'adres');
        url.searchParams.set('rows', '1');
        url.searchParams.set('distance', '150');
        const response = await fetch(url.toString());
        if (!response.ok) throw new Error('PDOK HTTP ' + response.status);
        const data = await response.json();
        const result = data && data.response && data.response.docs &&
          data.response.docs[0];
        let address = 'Geen bekend adres binnen 150 meter';
        if (result) {
          const street = result.straatnaam || '';
          const house = result.huisnummer || '';
          const place = result.woonplaatsnaam || '';
          const postcode = result.postcode || '';
          const suffix = result.huisletter || '';
          address = street && house
            ? [street + ' ' + house + suffix, (postcode + ' ' + place).trim()].join(', ')
            : result.weergavenaam || address;
        }
        addressCache.set(key, address);
        return address;
      } catch (error) {
        console.warn('PDOK-adres niet beschikbaar', error);
        return 'Adres niet beschikbaar — coördinaten blijven zichtbaar';
      } finally {
        addressPending.delete(key);
      }
    })();
    addressPending.set(key, promise);
    return promise;
  }

  renderDetail = function () {
    const t = trackers.find(function (row) { return row.id === selectedId; });
    if (!t) {
      detailContent.className = 'detail-empty';
      detailContent.textContent = 'Selecteer een tracker op de kaart of in de tabel.';
      return;
    }
    const meta = STATUS_META[t.status] || STATUS_META.unassigned;
    const hasGps = coords(t);
    const at = gpsTime(t);
    const contact = t.laatstBijgewerkt ? Date.parse(t.laatstBijgewerkt) : NaN;
    const gpsAt = at ? Date.parse(at) : NaN;
    const gpsStale = !hasGps || (Number.isFinite(contact) && Number.isFinite(gpsAt)
      && contact - gpsAt > 5 * 60 * 1000);

    const history = (t.history || []).slice().sort(function (a,b) {
      return Date.parse(b.tijd) - Date.parse(a.tijd);
    }).map(function (h) {
      return '<li><span>' + esc(h.plaats) +
        '<span class="coords" style="display:block">' +
        h.lat.toFixed(6) + ', ' + h.lon.toFixed(6) +
        '</span></span><span class="history-time">' +
        esc(dateLabel(h.tijd)) + '</span></li>';
    }).join('');

    // Bestaande CSS-klassen behouden; geen kleur-, font- of layoutwijziging.
    detailContent.className = 'detail-body';
    detailContent.innerHTML = [
      '<div class="detail-title-row"><div class="detail-title-with-icon">',
      '<img src="' + getMaterialIconUrl(t) + '" alt="Materiaal" class="detail-icon"/>',
      '<div><h3 class="detail-title">' + esc(t.materiaal) + '</h3>',
      '<div class="detail-sub">' + esc(t.type) + ' · ' + esc(t.project) + '</div>',
      '</div></div><span class="badge badge-' + esc(t.status) + '">' +
        esc(meta.label) + '</span></div>',
      '<div class="alert-banner alert-' + esc(t.status) + '">' + esc(t.melding) + '</div>',
      gpsStale ? '<div class="alert-banner alert-offline">Laatste TTN-contact is geen nieuwe GPS-locatie. De kaart toont de laatst bekende geldige positie.</div>' : '',
      '<div class="detail-grid">',
      '<div class="detail-item"><div class="detail-item-label">Bordcode</div><div class="detail-item-value">' +
        esc(t.bordcode || '-') + '</div></div>',
      '<div class="detail-item"><div class="detail-item-label">Opmerkingen</div><div class="detail-item-value">' +
        esc(t.notes || '-') + '</div></div>',
      '<div class="detail-item"><div class="detail-item-label">Tracker ID</div>',
      '<div class="detail-item-value">' + esc(t.id) + '</div></div>',
      '<div class="detail-item"><div class="detail-item-label">Afstand tot project</div>',
      '<div class="detail-item-value">' + (Number.isFinite(t.afstandKm)
        ? t.afstandKm.toFixed(1) + ' km' : 'Onbekend') + '</div></div>',
      '<div class="detail-item"><div class="detail-item-label">Laatste GPS-locatie (bij benadering)</div>',
      '<div class="detail-item-value" id="rm-live-address">' +
        (hasGps ? esc(addressCache.get(addressKey(t.lat,t.lon)) || 'Adres opzoeken…')
          : 'Geen geldige GPS-positie') + '</div>',
      '<div class="coords">' + (hasGps
        ? 'Latitude: ' + t.lat.toFixed(6) + ' / Longitude: ' + t.lon.toFixed(6)
        : 'Latitude/Longitude onbekend') + '</div></div>',
      '<div class="detail-item"><div class="detail-item-label">Laatste GPS-fix</div>',
      '<div class="detail-item-value">' + esc(dateLabel(at)) + '</div></div>',
      '<div class="detail-item"><div class="detail-item-label">Laatste melding</div>',
      '<div class="detail-item-value">' + esc(t.locatieNaam) + '</div></div>',
      '<div class="detail-item"><div class="detail-item-label">Laatste TTN-contact</div>',
      '<div class="detail-item-value">' + esc(dateLabel(t.laatstBijgewerkt)) + '</div></div>',
      '<div class="detail-item"><div class="detail-item-label">Batterij</div>',
      '<div class="detail-item-value">' + esc(batteryLabel(t)) + '</div></div>',
      '<div class="detail-item"><div class="detail-item-label">Spanning (ruw)</div>',
      '<div class="detail-item-value">' + (Number.isFinite(t.batterijSpanning)
        ? t.batterijSpanning.toFixed(2) + ' V (ongekalibreerd)' : 'Onbekend') +
        '</div></div></div>',
      '<div class="history-section"><div class="history-title">Heltec-scherm (TTN)</div>',
       '<p class="coords">Scherm standaard donker. Aan = 30 sec tonen; TTN Class A ontvangt het verzoek pas bij een volgende uplink.</p>',
       '<button type="button" class="btn btn-secondary btn-sm" data-screen="on">Scherm 30 sec aan</button> ',
       '<button type="button" class="btn btn-ghost btn-sm" data-screen="off">Scherm uit</button>',
       '<p id="screen-feedback" class="coords" role="status" aria-live="polite">De huidige schermstand is onbekend.</p></div>',
       '<div class="history-section"><div class="history-title">Recente GPS-locatiegeschiedenis</div>',
      '<ul class="history-list">' + history + '</ul></div>',
      (t.registered && currentUser && currentUser.role !== 'viewer'
        ? '<button id="btn-edit-tracker" class="btn btn-primary" type="button">Tracker bewerken</button> ' : ''),
      '<button id="btn-focus-map" class="btn btn-secondary" type="button"' +
        (hasGps ? '' : ' disabled') + '>📍 Centreer kaart op dit materiaal &amp; spoor</button>'
    ].join('');

    detailContent.querySelectorAll('[data-screen]').forEach(function (button) {
      button.addEventListener('click', async function () {
        const feedback = document.getElementById('screen-feedback'), enabled = button.dataset.screen === 'on';
        button.disabled = true;
        if(feedback) feedback.textContent = 'TTN-verzoek versturen…';
        try {
          const response = await fetch('/api/trackers/' + encodeURIComponent(t.devEui) + '/screen', {
            method:'POST', credentials:'same-origin', headers:{'Content-Type':'application/json'},
            body:JSON.stringify({enabled:enabled})
          });
          const answer = await response.json();
          if(!response.ok) throw new Error(answer.error || 'HTTP ' + response.status);
          if(feedback) feedback.textContent = 'In TTN-wachtrij. Schermstand niet bevestigd; volgende uplink afwachten.';
        } catch(e) { if(feedback) feedback.textContent = 'Niet ingepland: ' + e.message; }
        finally { button.disabled = false; }
      });
    });

    const editButton = document.getElementById('btn-edit-tracker');
    if (editButton) editButton.addEventListener('click', function () {
      if (window.rmOpenTrackerEdit) window.rmOpenTrackerEdit(t.id);
    });
    const button = document.getElementById('btn-focus-map');
    button.addEventListener('click', function () {
      if (!coords(t)) return;
      map.setView([t.lat, t.lon], 13, { animate: true });
      renderHistoryOnMap();
    });

    if (hasGps && !addressCache.has(addressKey(t.lat, t.lon))) {
      const expectedId = t.id;
      const expectedAddressKey = addressKey(t.lat, t.lon);
      lookupAddress(t).then(function (address) {
        const current = trackers.find(function (x) { return x.id === selectedId; });
        if (!current || current.id !== expectedId ||
            !coords(current) || addressKey(current.lat, current.lon) !== expectedAddressKey)
          return;
        const el = document.getElementById('rm-live-address');
        if (el) el.textContent = address;
      });
    }
  };

  renderTablePage = function (list) {
    visibleCount.textContent = list.length.toLocaleString('nl-NL');
    const pageCount = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
    if (state.page > pageCount) state.page = pageCount;
    pageInfo.textContent = 'Pagina ' + state.page + ' van ' + pageCount;
    pagePrev.disabled = state.page <= 1;
    pageNext.disabled = state.page >= pageCount;
    const rows = list.slice((state.page - 1) * PAGE_SIZE, state.page * PAGE_SIZE);
    if (!rows.length) {
      tableBody.innerHTML = '<tr><td colspan="8">Geen materialen gevonden.</td></tr>';
      return;
    }
    tableBody.innerHTML = rows.map(function (t) {
      const meta = STATUS_META[t.status] || STATUS_META.unassigned;
      const position = coords(t)
        ? (t.lat.toFixed(6) + ', ' + t.lon.toFixed(6)) : 'Geen GPS-positie';
      const lastGps = gpsTime(t);
      const battery = batteryLabel(t);
      return '<tr data-id="' + esc(t.id) + '"' +
        (t.id === selectedId ? ' class="selected"' : '') + '>' +
        '<td><strong>' + esc(t.materiaal) + '</strong></td>' +
        '<td>' + esc(t.type) + '</td><td>' + esc(t.project) + '</td>' +
        '<td><code>' + esc(t.id) + '</code></td>' +
        '<td>' + esc(position) + '<div class="coords">GPS: ' +
          esc(dateLabel(lastGps)) + '</div></td>' +
        '<td>' + esc(dateLabel(t.laatstBijgewerkt)) +
          '<div class="coords">TTN-contact</div></td>' +
        '<td>' + esc(battery) +
          (Number.isFinite(t.batterijSpanning)
            ? '<div class="coords">' + t.batterijSpanning.toFixed(2) + ' V</div>'
            : '') + '</td>' +
        '<td><span class="badge badge-' + esc(t.status) + '">' +
          esc(meta.label) + '</span></td></tr>';
    }).join('');

    tableBody.querySelectorAll('tr[data-id]').forEach(function (row) {
      row.addEventListener('click', function () {
        selectedId = row.dataset.id;
        renderDetail();
        renderHistoryOnMap();
        renderTablePage(currentFiltered);
        const t = trackers.find(function (x) { return x.id === selectedId; });
        if (coords(t)) map.setView([t.lat, t.lon], 13, { animate: true });
      });
    });
  };

  function applySnapshot(body) {
    if (!body || !Array.isArray(body.trackers)) throw new Error('Ongeldige live-API respons');
    const dataDigest = JSON.stringify(body);
    if (dataDigest === lastDataDigest) return;
    lastDataDigest = dataDigest;

    PROJECTS = {};
    for (const p of (Array.isArray(body.projects) ? body.projects : [])) {
      const lat = numeric(p.lat), lon = numeric(p.lon);
      if (!p.project || lat === null || lon === null) continue;
      PROJECTS[p.project] = {
        plaats: p.plaats || p.project,
        lat: lat, lon: lon,
        radiusKm: numeric(p.radiusKm) || 3.0,
        projectNumber: p.projectNumber || '',
        status: p.status || 'Actief',
        createdAt: p.createdAt || null
      };
    }
    const previousProject = state.project;
    populateOptions();
    if (previousProject === 'all' || PROJECTS[previousProject]) {
      projectFilter.value = previousProject;
    } else {
      state.project = 'all';
    }
    trackers = body.trackers.filter(function (t) {
      return t && t.id && t.devEui;
    }).map(normalize);

    if (!trackers.some(function (t) { return t.id === selectedId; })) {
      selectedId = trackers.length ? trackers[0].id : null;
    }
    renderAll(); // renderMap gebruikt incrementele markers i.p.v. clearLayers
    if (typeof window.rmCheckUnregistered === 'function') window.rmCheckUnregistered();
    const subtitle = document.getElementById('header-subtitle');
    if (subtitle) subtitle.textContent =
      'Live locaties van ' + trackers.length.toLocaleString('nl-NL') + ' trackers';
    dataBanner.classList.add('hidden');
    if (firstMapFocus) {
      firstMapFocus = false;
      const firstWithGps = trackers.find(coords);
      if (firstWithGps && trackers.length <= 25)
        map.setView([firstWithGps.lat, firstWithGps.lon], 12, { animate: false });
    }
  }

  async function refreshLive() {
    if (refreshing) { refreshRequested = true; return; }
    refreshing = true;
    try {
      const response = await fetch('/api/trackers', {
        cache: 'no-store', credentials: 'same-origin'
      });
      if (response.status === 401 || response.status === 403) {
        showDataBanner('Je sessie is verlopen of heeft geen toegang. Log opnieuw in.', true);
        return;
      }
      if (!response.ok) throw new Error('Live API HTTP ' + response.status);
      const data = await response.json();
      applySnapshot(data);
    } catch (error) {
      console.error('RM live-gegevens niet beschikbaar', error);
      showDataBanner('Live trackerdata kon niet worden geladen (Node API). Controleer de serverlog.', true);
    } finally {
      refreshing = false;
      if (refreshRequested) {
        refreshRequested = false;
        refreshLive();
      }
    }
  }

  window.rmLiveStart = async function () {
    if (initialized) return;
    initialized = true;
    await precacheIconsAsPng();
    await refreshLive();
    if (typeof EventSource !== 'undefined') {
      events = new EventSource('/api/live');
      events.addEventListener('trackers', refreshLive);
      events.onerror = function () {
        console.warn('SSE tijdelijk verbroken; browser probeert opnieuw te verbinden');
      };
    }
    // Reserve: herstel verloren SSE notificaties zonder volledige paginaverversing.
    fallbackTimer = setInterval(refreshLive, 60000);
  };

  window.rmLiveRefresh = refreshLive;

  window.rmLiveStop = function () {
    if (events) { events.close(); events = null; }
    if (fallbackTimer) { clearInterval(fallbackTimer); fallbackTimer = null; }
    initialized = false;
  };
})();
