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

  const historyCache = new Map();
  const historyLoading = new Set();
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
  let lastAlertDigest = null;
  const HEALTH_TEXT = { active:'Actief', inactive:'Inactief', unknown:'Onbekend' };
  const GEOFENCE_MARGIN_KM = 0.01; // 10m marge tegen GPS-ruis aan de grens

  function ttnConnection(lastContact, now) {
    if (!lastContact) return 'unknown';
    const stamp = Date.parse(lastContact);
    if (!Number.isFinite(stamp) || stamp > now + 5 * 60000) return 'unknown';
    return now - stamp > 30 * 3600000 ? 'inactive' : 'active';
  }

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
    if (Number.isFinite(t.batterijSpanning))
      return t.batterijSpanning.toFixed(2) + ' V (ruw; % onbekend)';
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
      deviceId: String(t.deviceId || ''),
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
      lastTtnContact: t.lastTtnContact || null,
      lastMovementAt: t.lastMovementAt || null,
      lastMovementMeters: numeric(t.lastMovementMeters),
      batterijPct: numeric(t.batterijPct),
      batterijSpanning: numeric(t.batterijSpanning),
      batterijStatus: String(t.batterijStatus || 'Onbekend')
    };
    item.history = (historyCache.get(item.devEui) || (Array.isArray(t.history) ? t.history : [])).filter(function (h) {
      return h && Number.isFinite(Number(h.lat)) && Number.isFinite(Number(h.lon)) &&
        !(Number(h.lat) === 0 && Number(h.lon) === 0);
    }).map(function (h) {
      return { tijd: h.tijd, plaats: h.plaats || 'GPS via TTN',
        lat: Number(h.lat), lon: Number(h.lon) };
    });
    item.ttnHealth = ttnConnection(item.lastTtnContact, Date.now());
    return evaluateTrackerStatus(item);
  }

  // De originele code gaf ongekoppelde projecten groen en onbekende batterijen 100%.
  evaluateTrackerStatus = function (t, referenceNowMs) {
    const now = referenceNowMs || Date.now();
    const project = PROJECTS[t.project];
    // TTN-contact wordt uitsluitend bewezen door events in tracker_state,
    // nooit door handmatig geïmporteerde Excel-timestamps of GPS-ruis.
    t.ttnHealth = ttnConnection(t.lastTtnContact, now);
    const offline = t.ttnHealth !== 'active';
    t.afstandKm = null;
    t.geofenceAlert = false;
    t.outsideZoneMeters = null;

    if (project && coords(t) && Number.isFinite(project.lat) &&
        Number.isFinite(project.lon)) {
      t.afstandKm = haversineKm(project.lat, project.lon, t.lat, t.lon);
      t.outsideZoneMeters = Math.round((t.afstandKm - project.radiusKm) * 1000);
      t.geofenceAlert = t.outsideZoneMeters > GEOFENCE_MARGIN_KM * 1000;
    }
    // GPS-geofencealarm is afzonderlijk zichtbaar van de verbindingsstatus:
    // zelfs een inactieve tracker kan nog een laatst bekende positie buiten de zone hebben.
    if (t.geofenceAlert) {
      t.status = 'moved';
      t.melding = 'ALARM: laatst bekende GPS-locatie ligt ' + t.outsideZoneMeters +
        ' meter buiten projectzone ' + t.project + '.' +
        (offline ? ' TTN-verbinding: ' + HEALTH_TEXT[t.ttnHealth] + '.' : '');
      return t;
    }
    if (offline) {
      t.status = 'offline';
      t.melding = t.ttnHealth === 'unknown'
        ? 'Nog nooit een echte TTN-uplink ontvangen: trackerstatus onbekend.'
        : 'Al langer dan 30 uur geen TTN-bericht: tracker inactief of buiten bereik.';
      return t;
    }
    // Heltec meet een ruwe, ongekalibreerde spanning, geen betrouwbaar percentage.
    // Waarschuw indicatief bij een lage spanning, zonder een batterijduur te verzinnen.
    if (Number.isFinite(t.batterijPct) && t.batterijPct < 20) {
      t.status = 'low_battery';
      t.melding = 'Batterij bijna leeg (' + t.batterijPct + '%).';
      return t;
    }
    if (t.batterijStatus && t.batterijStatus.indexOf('Lage spanningsmeting') === 0) {
      t.status = 'low_battery';
      t.melding = 'Lage batterijspanning gemeten (' +
        (Number.isFinite(t.batterijSpanning) ? t.batterijSpanning.toFixed(2) + ' V' : 'onbekend') +
        '). Meting is ongekalibreerd: controleer batterij en bekabeling met een multimeter.';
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
      '<div>TTN-verbinding: ' + esc(HEALTH_TEXT[t.ttnHealth]) + '</div>' +
      (Number.isFinite(t.lastMovementMeters) ? '<div>Laatste bevestigde verplaatsing: ' +
        t.lastMovementMeters + ' m</div>' : '') +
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
    if (t && t.devEui && !historyCache.has(t.devEui) && !historyLoading.has(t.devEui)) {
      historyLoading.add(t.devEui);
      fetch('/api/trackers/' + encodeURIComponent(t.devEui) + '/events?limit=100', {
        cache: 'no-store', credentials: 'same-origin'
      }).then(function (response) {
        if (!response.ok) throw new Error('Historie HTTP ' + response.status);
        return response.json();
      }).then(function (body) {
        const h = Array.isArray(body.history) ? body.history : [];
        historyCache.set(t.devEui, h);
        const current = trackers.find(function (row) { return row.devEui === t.devEui; });
        if (current) current.history = h;
        if (selectedId === t.id) { renderDetail(); renderHistoryOnMap(); }
      }).catch(function (e) { console.warn('Historie niet beschikbaar', e.message); })
        .finally(function () { historyLoading.delete(t.devEui); });
    }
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
      (t.lastMovementAt && Date.now() - Date.parse(t.lastMovementAt) < 7 * 86400000 &&
        Number.isFinite(t.lastMovementMeters))
        ? '<div class="alert-banner" style="background:#eff6ff;color:#1d4ed8">' +
          'GPS-locatie veranderd met circa ' + t.lastMovementMeters +
          ' m (bevestigd ' + esc(dateLabel(t.lastMovementAt)) + ').</div>' : '',
      gpsStale ? '<div class="alert-banner alert-offline">Laatste TTN-contact is geen nieuwe GPS-locatie. De kaart toont de laatst bekende geldige positie.</div>' : '',
      '<div class="detail-grid">',
      '<div class="detail-item"><div class="detail-item-label">TTN-verbinding</div>',
      '<div class="detail-item-value"><span class="health-inline health-' + esc(t.ttnHealth) + '">' +
        esc(HEALTH_TEXT[t.ttnHealth]) + '</span></div></div>',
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
      '<div class="detail-item"><div class="detail-item-label">Laatste echte TTN-contact</div>',
      '<div class="detail-item-value">' + esc(dateLabel(t.lastTtnContact)) + '</div></div>',
      '<div class="detail-item"><div class="detail-item-label">Batterijstatus (indicatief)</div>',
      '<div class="detail-item-value">' + esc(t.batterijStatus) +
        '<div class="coords">' + esc(batteryLabel(t)) + '</div></div></div>',
      '<div class="detail-item"><div class="detail-item-label">Spanning (ruw)</div>',
      '<div class="detail-item-value">' + (Number.isFinite(t.batterijSpanning)
        ? t.batterijSpanning.toFixed(2) + ' V (ongekalibreerd)' : 'Onbekend') +
        '</div></div></div>',
      '<div class="history-section"><div class="history-title">Heltec-scherm (TTN)</div>',
       '<p class="coords">Standaard donker; 30 seconden tonen of uitzetten. TTN Class A ontvangt het verzoek pas na de volgende uplink.</p>',
       '<button type="button" class="btn btn-secondary btn-sm" data-screen="on"' +
         (t.deviceId ? '' : ' disabled') + '>Scherm 30 sec aan</button> ',
       '<button type="button" class="btn btn-ghost btn-sm" data-screen="off"' +
         (t.deviceId ? '' : ' disabled') + '>Scherm uit</button>',
       '<p class="coords" id="screen-feedback" role="status" aria-live="polite">' +
         (t.deviceId ? 'TTN-apparaat gekoppeld; actuele schermstand is onbekend.' : 'TTN device ID nog onbekend; eerst een uplink nodig.') + '</p></div>',
       '<div class="history-section"><div class="history-title">Recente GPS-locatiegeschiedenis</div>',
      '<ul class="history-list">' + history + '</ul></div>',
      (t.registered && currentUser && currentUser.role !== 'viewer'
        ? '<button id="btn-edit-tracker" class="btn btn-primary" type="button">Tracker bewerken</button> ' : ''),
      '<button id="btn-focus-map" class="btn btn-secondary" type="button"' +
        (hasGps ? '' : ' disabled') + '>📍 Centreer kaart op dit materiaal &amp; spoor</button>'
    ].join('');

    // Dit is een wachtrijverzoek, geen terugmelding van de fysieke schermstand.
    detailContent.querySelectorAll('[data-screen]').forEach(function (button) {
      button.addEventListener('click', async function () {
        const feedback = document.getElementById('screen-feedback');
        const enabled = button.dataset.screen === 'on';
        button.disabled = true;
        if(feedback) feedback.textContent = 'TTN-verzoek versturen…';
        try {
          const response = await fetch('/api/trackers/' + encodeURIComponent(t.devEui) + '/screen', {
            method:'POST', credentials:'same-origin',
            headers:{'Content-Type':'application/json'},
            body:JSON.stringify({enabled:enabled})
          });
          const answer = await response.json();
          if(!response.ok) throw new Error(answer.error || 'HTTP ' + response.status);
          if(feedback) feedback.textContent = 'In TTN-wachtrij. Schermstand niet bevestigd; volgende uplink afwachten.';
        } catch(e) {
          if(feedback) feedback.textContent = 'Niet ingepland: ' + e.message;
        } finally { button.disabled = false; }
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
      const battery = t.batterijStatus === 'Onbekend' ? batteryLabel(t) : t.batterijStatus;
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
            ? '<div class="coords">' + t.batterijSpanning.toFixed(2) + ' V (ruw)</div>'
            : '') + '</td>' +
        '<td><span class="badge badge-' + esc(t.status) + '">' +
          esc(meta.label) + '</span>' +
          '<div class="health-inline health-' + esc(t.ttnHealth) + '">TTN: ' +
          esc(HEALTH_TEXT[t.ttnHealth]) + '</div>' +
          (t.lastMovementAt && Number.isFinite(t.lastMovementMeters) ?
            '<div class="coords">Laatste GPS-verplaatsing: ' + t.lastMovementMeters +
            ' m (' + esc(dateLabel(t.lastMovementAt)) + ')</div>' : '') +
          '</td></tr>';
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


  function renderTrackerAlerts(movementAlerts) {
    const counters = { active:0, inactive:0, unknown:0 };
    const byEui = new Map(trackers.map(function (t) { return [t.devEui, t]; }));
    const messages = [];
    trackers.forEach(function (t) {
      counters[t.ttnHealth] = (counters[t.ttnHealth] || 0) + 1;
      if (t.geofenceAlert) {
        messages.push({ kind:'zone',devEui:t.devEui,
          title:'Buiten projectzone: ' + t.materiaal,
          text:'Project ' + t.project + ' · ' + t.outsideZoneMeters +
            ' m buiten de ingestelde zone. Laatst bekende GPS-locatie; TTN: ' +
            HEALTH_TEXT[t.ttnHealth] + '.',
          when:t.laatsteGpsFix || t.lastTtnContact || null });
      }
    });
    ['active','inactive','unknown'].forEach(function (key) {
      const node = document.getElementById('health-' + key + '-count');
      if (node) node.textContent = counters[key].toLocaleString('nl-NL');
    });
    const recentCutoff = Date.now() - 7 * 86400000;
    (Array.isArray(movementAlerts) ? movementAlerts : []).forEach(function (a) {
      const t = byEui.get(a.devEui);
      const time = Date.parse(a.receivedAt);
      if (!Number.isFinite(time) || time < recentCutoff || !t ||
          !Number.isFinite(Number(a.distanceM))) return;
      messages.push({kind:'change',devEui:a.devEui,
        title:'Locatie veranderd: ' + t.materiaal,
        text:'Bevestigde GPS-verplaatsing van circa ' +
          Math.round(Number(a.distanceM)) + ' m' +
          (t.project ? ' · ' + t.project : '') + '.',
        when:a.receivedAt });
    });
    messages.sort(function (a,b) {
      if (a.kind !== b.kind) return a.kind === 'zone' ? -1 : 1;
      return (Date.parse(b.when) || 0) - (Date.parse(a.when) || 0);
    });
    const countNode=document.getElementById('tracker-alert-count');
    if(countNode)countNode.textContent=String(messages.length);
    const panel=document.getElementById('tracker-alert-list');
    if(!panel)return;
    // Even bij honderden zone-alarmen blijven verse verplaatsingen zichtbaar.
    const visible=messages.filter(m=>m.kind==='zone').slice(0,5)
      .concat(messages.filter(m=>m.kind==='change').slice(0,5));
    const signature=JSON.stringify(visible);
    if(signature===lastAlertDigest)return;
    lastAlertDigest=signature;
    panel.innerHTML=visible.length ? visible.map(function (m) {
      return '<div class="tracker-alert-item alert-' + esc(m.kind) + '">' +
        '<div><div class="alert-title">' + (m.kind==='zone' ? '⚠ ' : '📍 ') +
        esc(m.title) + '</div><div class="alert-description">' + esc(m.text) +
        '</div><div class="alert-date">' + esc(dateLabel(m.when)) + '</div></div>' +
        '<button type="button" class="btn btn-secondary btn-sm" data-alert-eui="' +
        esc(m.devEui) + '">Bekijk op kaart</button></div>';
    }).join('') : '<p class="tracker-alert-empty">Geen zone-alarmen of recente bevestigde GPS-verplaatsingen.</p>';
    panel.querySelectorAll('button[data-alert-eui]').forEach(function (button) {
      button.addEventListener('click',function () {
        const target=byEui.get(button.dataset.alertEui);
        if (!target)return;
        state.search='';state.project='all';state.type='all';state.status='all';
        state.health='all';state.onlyExceptions=false;state.page=1;
        searchInput.value='';projectFilter.value='all';typeFilter.value='all';
        statusFilter.value='all';
        document.getElementById('health-filter').value='all';
        selectedId=target.id;
        renderAll();
        if (coords(target))map.setView([target.lat,target.lon],16,{animate:true});
      });
    });
  }

  const healthFilter = document.getElementById('health-filter');
  healthFilter.addEventListener('change', function () {
    state.health = healthFilter.value;
    state.page = 1;
    renderAll();
  });

  function applySnapshot(body) {
    if (!body || !Array.isArray(body.trackers)) throw new Error('Ongeldige live-API respons');
    // Status kan na 30 uur ook zonder nieuw bericht veranderen. Update de UI
    // minstens elke minuut, maar herteken niet 4.000 markers elke 20 seconden.
    const dataDigest = JSON.stringify([body.projects,body.trackers,body.movementAlerts,
      Math.floor(Date.now() / 60000)]);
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
    renderTrackerAlerts(body.movementAlerts);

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
      showDataBanner('Live trackerdata kon niet worden geladen (Cloudflare API). Controleer de Worker-logs.', true);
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
    // Workers + D1 have no dedicated push server in this phase.
    // 20-second polling preserves the original map/layout and avoids long-held SSE connections.
    fallbackTimer = setInterval(refreshLive, 20000);
  };

  window.rmLiveRefresh = refreshLive;

  window.rmLiveStop = function () {
    if (events) { events.close(); events = null; }
    if (fallbackTimer) { clearInterval(fallbackTimer); fallbackTimer = null; }
    initialized = false;
  };
})();
