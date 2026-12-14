
const STATUS_META = {
  ok: { label: 'OK (Binnen geofence)', color: '#16a34a', priority: 4 },
  moved: { label: 'Afwijkende locatie', color: '#dc2626', priority: 1 },
  low_battery: { label: 'Batterij bijna leeg', color: '#d97706', priority: 2 },
  offline: { label: 'Lang geen signaal', color: '#6b7280', priority: 3 },
  unassigned: { label: 'Project niet gekoppeld', color: '#64748b', priority: 5 }
};

const PAGE_SIZE = 50;
let PROJECTS = {};
let trackers = [];
let selectedId = null;

const state = {
  search: '',
  project: 'all',
  type: 'all',
  status: 'all',
  onlyExceptions: false,
  page: 1
};

function haversineKm(lat1, lon1, lat2, lon2) {
  const rad = n => n * Math.PI / 180;
  const R = 6371;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) *
    Math.cos(rad(lat2)) *
    Math.sin(dLon / 2) ** 2;

  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function geldigeCoordinaten(lat, lon) {
  return Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90 && lat <= 90 &&
    lon >= -180 && lon <= 180 &&
    !(lat === 0 && lon === 0);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[c]);
}

function formatDateTime(value) {
  if (!value || !Number.isFinite(Date.parse(value))) {
    return 'Onbekend';
  }

  return new Date(value).toLocaleString('nl-NL', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function formatHoursAgo(value) {
  const tijd = Date.parse(value);
  if (!Number.isFinite(tijd)) return 'Onbekend';

  const uren = Math.max(0, Math.round((Date.now() - tijd) / 3600000));

  if (uren < 1) return 'Zojuist';
  if (uren === 1) return '1 uur geleden';
  if (uren < 24) return `${uren} uur geleden`;

  const dagen = Math.floor(uren / 24);
  return `${dagen} dag${dagen !== 1 ? 'en' : ''} geleden`;
}

function laatsteGeldigeGpsTijd(tracker) {
  const historie = Array.isArray(tracker.history) ? tracker.history : [];

  const geldig = historie.filter(h =>
    geldigeCoordinaten(Number(h.lat), Number(h.lon)) &&
    h.tijd &&
    Number.isFinite(Date.parse(h.tijd))
  );

  if (!geldig.length) return null;

  return geldig.reduce((nieuwste, h) =>
    Date.parse(h.tijd) > Date.parse(nieuwste.tijd)
      ? h
      : nieuwste
  ).tijd;
}

function estimateBatteryDays(pct) {
  if (!Number.isFinite(pct)) return null;
  return Math.max(1, Math.round(pct / 100 * 365));
}

function showBattery(pct) {
  if (!Number.isFinite(pct)) return 'Onbekend';
  return `${pct}% (~${estimateBatteryDays(pct)} dgn, indicatief)`;
}

function getBatteryColor(pct) {
  if (!Number.isFinite(pct)) return '#94a3b8';
  if (pct < 20) return '#d97706';
  if (pct <= 50) return '#eab308';
  return '#16a34a';
}

function evaluateTrackerStatus(tracker, nowMs = Date.now()) {
  const project = PROJECTS[tracker.project];

  tracker.afstandKm = null;

  const laatsteContact = Date.parse(tracker.laatstBijgewerkt);
  const urenOffline = Number.isFinite(laatsteContact)
    ? (nowMs - laatsteContact) / 3600000
    : Infinity;

  if (
    project &&
    geldigeCoordinaten(project.lat, project.lon) &&
    geldigeCoordinaten(tracker.lat, tracker.lon)
  ) {
    tracker.afstandKm = haversineKm(
      project.lat,
      project.lon,
      tracker.lat,
      tracker.lon
    );

    if (tracker.afstandKm > project.radiusKm) {
      tracker.status = 'moved';
      tracker.melding =
        `Afwijkende locatie: ${tracker.afstandKm.toFixed(1)} km ` +
        `van project ${tracker.project}.`;
      return tracker;
    }
  }

  if (urenOffline > 24) {
    tracker.status = 'offline';
    tracker.melding = 'Al langer dan 24 uur geen TTN-bericht ontvangen.';
    return tracker;
  }

  if (Number.isFinite(tracker.batterijPct) && tracker.batterijPct < 20) {
    tracker.status = 'low_battery';
    tracker.melding = `Batterij bijna leeg (${tracker.batterijPct}%).`;
    return tracker;
  }

  if (!project || tracker.afstandKm === null) {
    tracker.status = 'unassigned';
    tracker.melding =
      'Tracker ontvangt berichten, maar is nog niet aan een project gekoppeld.';
    return tracker;
  }

  tracker.status = 'ok';
  tracker.melding =
    `Binnen projectzone ${tracker.project} ` +
    `(afstand ${tracker.afstandKm.toFixed(1)} km).`;

  return tracker;
}

// --------------------------------------------------
// ADRES ZOEKEN VIA PDOK
// --------------------------------------------------

const adresCache = new Map();
const adresAanvragen = new Map();
const ADRES_MAX_AFSTAND_M = 150;

function adresSleutel(lat, lon) {
  return `${lat.toFixed(4)},${lon.toFixed(4)}`;
}

async function zoekDichtstbijzijndAdres(lat, lon) {
  if (!geldigeCoordinaten(lat, lon)) {
    return 'Geen geldige GPS-positie';
  }

  const sleutel = adresSleutel(lat, lon);

  if (adresCache.has(sleutel)) {
    return adresCache.get(sleutel);
  }

  if (adresAanvragen.has(sleutel)) {
    return adresAanvragen.get(sleutel);
  }

  const aanvraag = (async () => {
    try {
      const url = new URL(
        'https://api.pdok.nl/bzk/locatieserver/search/v3_1/reverse'
      );

      url.searchParams.set('lat', String(lat));
      url.searchParams.set('lon', String(lon));
      url.searchParams.set('type', 'adres');
      url.searchParams.set('distance', String(ADRES_MAX_AFSTAND_M));
      url.searchParams.set('rows', '1');
      url.searchParams.set('wt', 'json');

      const response = await fetch(url.toString());

      if (!response.ok) {
        throw new Error(`PDOK HTTP ${response.status}`);
      }

      const json = await response.json();
      const adres = json?.response?.docs?.[0];

      if (!adres) {
        return 'Geen adres gevonden bij deze GPS-locatie';
      }

      const straat = adres.straatnaam || '';
      const nummer = adres.huisnummer || '';
      const letter = adres.huisletter || '';
      const toevoeging = adres.huisnummertoevoeging
        ? `-${adres.huisnummertoevoeging}`
        : '';
      const postcode = adres.postcode || '';
      const plaats = adres.woonplaatsnaam || '';

      const volledigAdres = straat && nummer
        ? `${straat} ${nummer}${letter}${toevoeging}, ${postcode} ${plaats}`
        : adres.weergavenaam || 'Adres onbekend';

      adresCache.set(sleutel, volledigAdres);

      return volledigAdres;
    } catch (error) {
      console.warn('Adres opzoeken mislukt:', error);
      return 'Adres niet beschikbaar — GPS-coördinaten bekend';
    } finally {
      adresAanvragen.delete(sleutel);
    }
  })();

  adresAanvragen.set(sleutel, aanvraag);

  return aanvraag;
}

// --------------------------------------------------
// KAART
// --------------------------------------------------

const map = L.map('map', {
  preferCanvas: true
}).setView([52.36, 5.35], 9);

L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '&copy; OpenStreetMap-bijdragers'
}).addTo(map);

const clusterGroup = L.markerClusterGroup({
  chunkedLoading: true,
  maxClusterRadius: 65,
  spiderfyOnMaxZoom: true,
  disableClusteringAtZoom: 18,
  removeOutsideVisibleBounds: true
});

map.addLayer(clusterGroup);

const geofenceLayer = L.layerGroup().addTo(map);
const historyLayer = L.layerGroup().addTo(map);

// --------------------------------------------------
// HTML ELEMENTEN
// --------------------------------------------------

const searchInput = document.getElementById('search-input');
const projectFilter = document.getElementById('project-filter');
const typeFilter = document.getElementById('type-filter');
const statusFilter = document.getElementById('status-filter');

const tableBody = document.getElementById('table-body');
const projectSummaryBody = document.getElementById('project-summary-body');
const detailContent = document.getElementById('detail-content');
const visibleCount = document.getElementById('visible-count');

const toggleGeofences = document.getElementById('toggle-geofences');
const pagePrev = document.getElementById('page-prev');
const pageNext = document.getElementById('page-next');
const pageInfo = document.getElementById('page-info');

const kpiCards = document.querySelectorAll('.kpi-card');

const dataBanner = document.getElementById('data-status-banner');
const excelFileInput = document.getElementById('excel-file-input');

let currentFiltered = [];

// Extra status voor niet-gekoppelde trackers
if (!statusFilter.querySelector('option[value="unassigned"]')) {
  const option = document.createElement('option');
  option.value = 'unassigned';
  option.textContent = 'Project niet gekoppeld';
  statusFilter.appendChild(option);
}

function populateOptions() {
  projectFilter.innerHTML = '<option value="all">Alle projecten</option>';

  for (const naam of Object.keys(PROJECTS)) {
    const option = document.createElement('option');
    option.value = naam;
    option.textContent = naam;
    projectFilter.appendChild(option);
  }
}

function renderGeofences() {
  geofenceLayer.clearLayers();

  if (!toggleGeofences.checked) return;

  for (const [naam, project] of Object.entries(PROJECTS)) {
    if (state.project !== 'all' && state.project !== naam) continue;

    if (!geldigeCoordinaten(project.lat, project.lon)) continue;

    L.circle([project.lat, project.lon], {
      radius: project.radiusKm * 1000,
      color: '#0f4c81',
      weight: 1.5,
      dashArray: '6 5',
      fillColor: '#3b82f6',
      fillOpacity: 0.06
    }).bindTooltip(
      `${naam} (geofence: ${project.radiusKm} km)`
    ).addTo(geofenceLayer);
  }
}

function getFilteredTrackers() {
  const zoekterm = state.search.trim().toLowerCase();

  const resultaat = trackers.filter(t => {
    if (state.onlyExceptions && t.status === 'ok') return false;
    if (state.project !== 'all' && t.project !== state.project) return false;
    if (state.type !== 'all' && t.type !== state.type) return false;
    if (state.status !== 'all' && t.status !== state.status) return false;

    if (zoekterm) {
      const tekst =
        `${t.materiaal} ${t.id} ${t.project} ${t.locatieNaam} ${t.type}`
          .toLowerCase();

      if (!tekst.includes(zoekterm)) return false;
    }

    return true;
  });

  if (state.onlyExceptions) {
    resultaat.sort((a, b) =>
      STATUS_META[a.status].priority - STATUS_META[b.status].priority
    );
  }

  return resultaat;
}

// --------------------------------------------------
// KPI KAARTEN
// --------------------------------------------------

function renderKpis() {
  const aantallen = {
    ok: 0,
    moved: 0,
    low_battery: 0,
    offline: 0
  };

  for (const tracker of trackers) {
    if (tracker.status in aantallen) {
      aantallen[tracker.status]++;
    }
  }

  document.getElementById('kpi-total').textContent = trackers.length;
  document.getElementById('kpi-ok').textContent = aantallen.ok;
  document.getElementById('kpi-moved').textContent = aantallen.moved;
  document.getElementById('kpi-battery').textContent = aantallen.low_battery;
  document.getElementById('kpi-offline').textContent = aantallen.offline;
}

// --------------------------------------------------
// PROJECT OVERZICHT
// --------------------------------------------------

function renderProjectSummary() {
  const statistieken = {};

  for (const naam of Object.keys(PROJECTS)) {
    statistieken[naam] = {
      total: 0,
      moved: 0,
      low_battery: 0,
      offline: 0
    };
  }

  for (const tracker of trackers) {
    const project = statistieken[tracker.project];
    if (!project) continue;

    project.total++;

    if (tracker.status === 'moved') project.moved++;
    if (tracker.status === 'low_battery') project.low_battery++;
    if (tracker.status === 'offline') project.offline++;
  }

  projectSummaryBody.innerHTML = Object.entries(statistieken)
    .map(([naam, s]) => `
      <tr>
        <td><strong>${escapeHtml(naam)}</strong></td>
        <td>${PROJECTS[naam].radiusKm.toFixed(1)} km</td>
        <td>${s.total}</td>
        <td>${s.moved}</td>
        <td>${s.low_battery}</td>
        <td>${s.offline}</td>
      </tr>
    `).join('');
}

// --------------------------------------------------
// MATERIAAL ICONEN
// --------------------------------------------------

const PNG_ICON_CACHE = new Map();
const DIV_ICON_CACHE = new Map();

function getMaterialIconUrl(tracker) {
  const materiaal = String(tracker.materiaal || '').toUpperCase();

  if (materiaal.includes('J16')) return 'assets/icons/J16.svg';
  if (materiaal.includes('A01-50')) return 'assets/icons/A01-50s.svg';
  if (materiaal.includes('A01')) return 'assets/icons/a01%20030.svg';
  if (materiaal.includes('F01') || materiaal.includes('F05')) {
    return 'assets/icons/F01.svg';
  }
  if (materiaal.includes('ZUIL')) return 'assets/icons/Verkeerszuil.svg';
  if (tracker.type === 'Hek') return 'assets/icons/Afzethek.svg';
  if (tracker.type === 'Baken') return 'assets/icons/Verkeersbaken.svg';

  return 'assets/icons/J16.svg';
}

function createMaterialDivIcon(tracker, isSelected) {
  const meta = STATUS_META[tracker.status] || STATUS_META.unassigned;
  const svgUrl = getMaterialIconUrl(tracker);
  const cacheKey = `${svgUrl}|${tracker.status}|${isSelected}`;

  if (DIV_ICON_CACHE.has(cacheKey)) {
    return DIV_ICON_CACHE.get(cacheKey);
  }

  const size = isSelected ? 36 : 30;

  const icon = L.divIcon({
    className: 'rm-marker-wrapper',
    html: `
      <div class="rm-map-icon ${isSelected ? 'selected' : ''}"
           style="border-color:${meta.color};width:${size}px;height:${size}px;">
        <img src="${svgUrl}" alt="Materiaal" />
      </div>
    `,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
    popupAnchor: [0, -size / 2]
  });

  DIV_ICON_CACHE.set(cacheKey, icon);
  return icon;
}

// --------------------------------------------------
// TRACKERS OP KAART
// --------------------------------------------------

function renderMap(list) {
  clusterGroup.clearLayers();

  const markers = [];

  for (const tracker of list) {
    if (!geldigeCoordinaten(tracker.lat, tracker.lon)) continue;

    const marker = L.marker([tracker.lat, tracker.lon], {
      icon: createMaterialDivIcon(
        tracker,
        tracker.id === selectedId
      )
    });

    marker.on('click', () => {
      selectedId = tracker.id;

      marker.bindPopup(`
        <strong>${escapeHtml(tracker.materiaal)}</strong>
        <div>${escapeHtml(tracker.project)}</div>
        <div>Lat: ${tracker.lat.toFixed(6)}</div>
        <div>Lon: ${tracker.lon.toFixed(6)}</div>
      `).openPopup();

      renderDetail();
      renderHistoryOnMap();
      renderTablePage(currentFiltered);
    });

    markers.push(marker);
  }

  clusterGroup.addLayers(markers);
}

// --------------------------------------------------
// VERPLAATSINGSHISTORIE OP KAART
// --------------------------------------------------

function renderHistoryOnMap() {
  historyLayer.clearLayers();

  const tracker = trackers.find(t => t.id === selectedId);

  if (!tracker || !Array.isArray(tracker.history)) return;

  const historie = tracker.history
    .filter(h => geldigeCoordinaten(Number(h.lat), Number(h.lon)))
    .sort((a, b) => Date.parse(a.tijd) - Date.parse(b.tijd));

  if (historie.length < 2) return;

  const punten = historie.map(h => [
    Number(h.lat),
    Number(h.lon)
  ]);

  L.polyline(punten, {
    color: '#0f4c81',
    weight: 3,
    dashArray: '6 6',
    opacity: 0.85
  }).addTo(historyLayer);

  historie.forEach((h, index) => {
    L.circleMarker([Number(h.lat), Number(h.lon)], {
      radius: index === historie.length - 1 ? 7 : 4,
      color: '#0f4c81',
      fillColor: index === historie.length - 1 ? '#dc2626' : '#ffffff',
      fillOpacity: 1
    }).bindTooltip(
      `${formatDateTime(h.tijd)} — ${Number(h.lat).toFixed(6)}, ${Number(h.lon).toFixed(6)}`
    ).addTo(historyLayer);
  });
}

// --------------------------------------------------
// DETAILPANEEL MET ADRES
// --------------------------------------------------

function renderDetail() {
  const item = trackers.find(t => t.id === selectedId);

  if (!item) {
    detailContent.className = 'detail-empty';
    detailContent.innerHTML =
      '<p>Selecteer een tracker op de kaart of in de tabel.</p>';
    return;
  }

  const meta = STATUS_META[item.status] || STATUS_META.unassigned;

  const gpsGeldig = geldigeCoordinaten(item.lat, item.lon);
  const gpsTijd = laatsteGeldigeGpsTijd(item);

  const gpsOuderDanContact =
    gpsTijd &&
    Number.isFinite(Date.parse(item.laatstBijgewerkt)) &&
    Date.parse(item.laatstBijgewerkt) - Date.parse(gpsTijd) > 5 * 60 * 1000;

  const historie = (item.history || [])
    .slice()
    .sort((a, b) => Date.parse(b.tijd) - Date.parse(a.tijd));

  const historyHtml = historie.map(h => {
    const lat = Number(h.lat);
    const lon = Number(h.lon);

    const positie = geldigeCoordinaten(lat, lon)
      ? `${lat.toFixed(6)}, ${lon.toFixed(6)}`
      : 'Geen GPS-positie';

    return `
      <li>
        <span>
          <strong>${escapeHtml(h.plaats || 'GPS via TTN')}</strong>
          <span class="coords" style="display:block">${positie}</span>
        </span>
        <span class="history-time">${formatDateTime(h.tijd)}</span>
      </li>
    `;
  }).join('');

  const adresSleutelHuidig = gpsGeldig
    ? adresSleutel(item.lat, item.lon)
    : null;

  const adresUitCache = gpsGeldig
    ? adresCache.get(adresSleutelHuidig)
    : null;

  const neutraleStatus = item.status === 'unassigned'
    ? 'style="background:#e2e8f0;color:#334155"'
    : '';

  detailContent.className = 'detail-body';

  detailContent.innerHTML = `
    <div class="detail-title-row">
      <div class="detail-title-with-icon">
        <img src="${getMaterialIconUrl(item)}"
             alt="${escapeHtml(item.type)}"
             class="detail-icon" />
        <div>
          <h3 class="detail-title">${escapeHtml(item.materiaal)}</h3>
          <div class="detail-sub">
            ${escapeHtml(item.type)} · ${escapeHtml(item.project)}
          </div>
        </div>
      </div>
      <span class="badge badge-${item.status}" ${neutraleStatus}>
        ${meta.label}
      </span>
    </div>

    <div class="alert-banner alert-${item.status}"
         ${neutraleStatus}>
      ${escapeHtml(item.melding)}
    </div>

    ${gpsOuderDanContact ? `
      <div class="alert-banner"
           style="background:#fff7ed;color:#9a3412">
        De laatste TTN-melding is nieuwer dan de laatste GPS-fix.
        De kaart toont dus een oudere, laatst bekende locatie.
      </div>
    ` : ''}

    <div class="detail-grid">

      <div class="detail-item">
        <div class="detail-item-label">Tracker ID</div>
        <div class="detail-item-value">${escapeHtml(item.id)}</div>
      </div>

      <div class="detail-item">
        <div class="detail-item-label">Afstand tot project</div>
        <div class="detail-item-value">
          ${Number.isFinite(item.afstandKm)
            ? item.afstandKm.toFixed(1) + ' km'
            : 'Onbekend'}
        </div>
      </div>

      <div class="detail-item" style="grid-column:1/-1">
        <div class="detail-item-label">
          Laatste bekende GPS-locatie — adres
        </div>
        <div class="detail-item-value" id="rm-laatste-adres">
          ${gpsGeldig
            ? escapeHtml(adresUitCache || 'Adres opzoeken via PDOK...')
            : 'Nog geen geldige GPS-locatie'}
        </div>
        <div class="coords" style="margin-top:5px">
          Latitude:
          ${gpsGeldig ? item.lat.toFixed(6) : 'Onbekend'}
        </div>
        <div class="coords">
          Longitude:
          ${gpsGeldig ? item.lon.toFixed(6) : 'Onbekend'}
        </div>
        <div class="coords">
          Laatste GPS-fix:
          ${gpsTijd ? formatDateTime(gpsTijd) : 'Onbekend'}
        </div>
      </div>

      <div class="detail-item">
        <div class="detail-item-label">Laatste melding</div>
        <div class="detail-item-value">
          ${escapeHtml(item.locatieNaam)}
        </div>
      </div>

      <div class="detail-item">
        <div class="detail-item-label">Laatst contact via TTN</div>
        <div class="detail-item-value">
          ${formatDateTime(item.laatstBijgewerkt)}
        </div>
      </div>

      <div class="detail-item">
        <div class="detail-item-label">Batterij &amp; restduur</div>
        <div class="detail-item-value">
          ${showBattery(item.batterijPct)}
        </div>
      </div>

      <div class="detail-item">
        <div class="detail-item-label">Spanning</div>
        <div class="detail-item-value">
          ${Number.isFinite(item.batterijSpanning)
            ? item.batterijSpanning.toFixed(2) + ' V'
            : 'Onbekend'}
        </div>
      </div>

    </div>

    <div class="history-section">
      <div class="history-title">
        Recente GPS-locatiegeschiedenis
      </div>
      <ul class="history-list">${historyHtml}</ul>
    </div>

    <button id="btn-focus-map"
            class="btn btn-secondary"
            type="button"
            ${gpsGeldig ? '' : 'disabled'}>
      📍 Centreer kaart op laatste GPS-punt
    </button>
  `;

  const focusButton = document.getElementById('btn-focus-map');

  focusButton.addEventListener('click', () => {
    if (!gpsGeldig) return;
    map.setView([item.lat, item.lon], 13, { animate: true });
    renderHistoryOnMap();
  });

  if (gpsGeldig && !adresUitCache) {
    const trackerId = item.id;

    zoekDichtstbijzijndAdres(item.lat, item.lon).then(adres => {
      const geselecteerd = trackers.find(t => t.id === selectedId);
      const element = document.getElementById('rm-laatste-adres');

      if (
        !element ||
        !geselecteerd ||
        geselecteerd.id !== trackerId ||
        !geldigeCoordinaten(geselecteerd.lat, geselecteerd.lon) ||
        adresSleutel(geselecteerd.lat, geselecteerd.lon) !== adresSleutelHuidig
      ) {
        return;
      }

      element.textContent = adres;
      renderTablePage(currentFiltered);
    });
  }
}

// --------------------------------------------------
// TRACKER TABEL
// --------------------------------------------------

function renderTablePage(list) {
  visibleCount.textContent = list.length.toLocaleString('nl-NL');

  const totaalPagina = Math.max(1, Math.ceil(list.length / PAGE_SIZE));

  if (state.page > totaalPagina) state.page = totaalPagina;

  pageInfo.textContent = `Pagina ${state.page} van ${totaalPagina}`;
  pagePrev.disabled = state.page <= 1;
  pageNext.disabled = state.page >= totaalPagina;

  if (!list.length) {
    tableBody.innerHTML =
      '<tr><td colspan="8">Geen materialen gevonden.</td></tr>';
    return;
  }

  const begin = (state.page - 1) * PAGE_SIZE;
  const huidigePagina = list.slice(begin, begin + PAGE_SIZE);

  tableBody.innerHTML = huidigePagina.map(t => {
    const meta = STATUS_META[t.status] || STATUS_META.unassigned;
    const geldig = geldigeCoordinaten(t.lat, t.lon);
    const adres = geldig
      ? adresCache.get(adresSleutel(t.lat, t.lon)) ||
        'Laatst bekende GPS-positie'
      : 'Geen GPS-positie';

    return `
      <tr data-id="${escapeHtml(t.id)}"
          class="${t.id === selectedId ? 'selected' : ''}">
        <td><strong>${escapeHtml(t.materiaal)}</strong></td>
        <td>${escapeHtml(t.type)}</td>
        <td>${escapeHtml(t.project)}</td>
        <td><code>${escapeHtml(t.id)}</code></td>
        <td>
          ${escapeHtml(adres)}
          <div class="coords">
            ${geldig
              ? `${t.lat.toFixed(6)}, ${t.lon.toFixed(6)}`
              : '—'}
          </div>
        </td>
        <td>
          ${formatDateTime(t.laatstBijgewerkt)}
          <div class="coords">
            ${formatHoursAgo(t.laatstBijgewerkt)}
          </div>
        </td>
        <td>
          ${showBattery(t.batterijPct)}
        </td>
        <td>
          <span class="badge badge-${t.status}">
            ${meta.label}
          </span>
        </td>
      </tr>
    `;
  }).join('');

  tableBody.querySelectorAll('tr[data-id]').forEach(row => {
    row.addEventListener('click', () => {
      selectedId = row.dataset.id;

      renderDetail();
      renderHistoryOnMap();
      renderTablePage(currentFiltered);

      const tracker = trackers.find(t => t.id === selectedId);

      if (tracker && geldigeCoordinaten(tracker.lat, tracker.lon)) {
        map.setView([tracker.lat, tracker.lon], 13, {
          animate: true
        });
      }
    });
  });
}

// --------------------------------------------------
// HELE DASHBOARD VERVERSEN
// --------------------------------------------------

function renderAll() {
  currentFiltered = getFilteredTrackers();

  renderKpis();
  renderProjectSummary();
  renderGeofences();
  renderMap(currentFiltered);
  renderHistoryOnMap();
  renderTablePage(currentFiltered);
  renderDetail();
}

// --------------------------------------------------
// CSV EXPORT
// --------------------------------------------------

function exportToCsv() {
  const rows = currentFiltered;

  const headers = [
    'Materiaal',
    'Type',
    'Project',
    'Tracker ID',
    'LoRa DevEUI',
    'Laatst bekende locatie',
    'Latitude',
    'Longitude',
    'Afstand tot project (km)',
    'Laatst bijgewerkt',
    'Batterij (%)',
    'Geschatte restduur (dagen)',
    'Spanning (V)',
    'Status',
    'Melding'
  ];

  const escapeCsv = value =>
    `"${String(value ?? '').replace(/"/g, '""')}"`;

  const lines = [
    headers.map(escapeCsv).join(';'),

    ...rows.map(t => [
      t.materiaal,
      t.type,
      t.project,
      t.id,
      t.devEui,
      t.locatieNaam,
      geldigeCoordinaten(t.lat, t.lon) ? t.lat : '',
      geldigeCoordinaten(t.lat, t.lon) ? t.lon : '',
      Number.isFinite(t.afstandKm) ? t.afstandKm : '',
      formatDateTime(t.laatstBijgewerkt),
      Number.isFinite(t.batterijPct) ? t.batterijPct : '',
      estimateBatteryDays(t.batterijPct) ?? '',
      Number.isFinite(t.batterijSpanning) ? t.batterijSpanning : '',
      (STATUS_META[t.status] || STATUS_META.unassigned).label,
      t.melding
    ].map(escapeCsv).join(';'))
  ];

  const csv = '\uFEFF' + lines.join('\r\n');
  const blob = new Blob([csv], {
    type: 'text/csv;charset=utf-8;'
  });

  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');

  link.href = url;
  link.download = `rm-verkeerstechniek-trackers-${rows.length}.csv`;

  document.body.appendChild(link);
  link.click();
  link.remove();

  URL.revokeObjectURL(url);
}

// --------------------------------------------------
// FILTERS EN KNOPPEN
// --------------------------------------------------

searchInput.addEventListener('input', e => {
  state.search = e.target.value;
  state.page = 1;
  renderAll();
});

projectFilter.addEventListener('change', e => {
  state.project = e.target.value;
  state.page = 1;
  renderAll();
});

typeFilter.addEventListener('change', e => {
  state.type = e.target.value;
  state.page = 1;
  renderAll();
});

statusFilter.addEventListener('change', e => {
  state.status = e.target.value;
  state.onlyExceptions = false;
  state.page = 1;
  renderAll();
});

toggleGeofences.addEventListener('change', renderGeofences);

kpiCards.forEach(card => {
  card.addEventListener('click', () => {
    state.status = card.dataset.statusFilter;
    state.onlyExceptions = false;
    state.page = 1;
    statusFilter.value = state.status;
    renderAll();
  });
});

pagePrev.addEventListener('click', () => {
  if (state.page > 1) {
    state.page--;
    renderTablePage(currentFiltered);
  }
});

pageNext.addEventListener('click', () => {
  if (state.page * PAGE_SIZE < currentFiltered.length) {
    state.page++;
    renderTablePage(currentFiltered);
  }
});

document.getElementById('btn-reset').addEventListener('click', () => {
  state.search = '';
  state.project = 'all';
  state.type = 'all';
  state.status = 'all';
  state.onlyExceptions = false;
  state.page = 1;

  searchInput.value = '';
  projectFilter.value = 'all';
  typeFilter.value = 'all';
  statusFilter.value = 'all';

  renderAll();
});

document.getElementById('btn-export')
  .addEventListener('click', exportToCsv);

// --------------------------------------------------
// EXCEL INLEZEN
// --------------------------------------------------

function showDataBanner(message, error = false) {
  dataBanner.textContent = message;
  dataBanner.classList.toggle('error', error);
  dataBanner.classList.remove('hidden');
}

function parseHistory(raw, row) {
  if (raw) {
    try {
      const historie = JSON.parse(raw);

      if (Array.isArray(historie)) {
        return historie;
      }
    } catch (error) {
      console.warn('Historie JSON ongeldig:', error);
    }
  }

  if (geldigeCoordinaten(Number(row.lat), Number(row.lon))) {
    return [{
      tijd: row.laatstBijgewerkt,
      plaats: row.locatieNaam || 'GPS via TTN',
      lat: Number(row.lat),
      lon: Number(row.lon)
    }];
  }

  return [];
}

async function loadWorkbookFromArrayBuffer(buffer) {
  const wb = XLSX.read(buffer, {
    type: 'array'
  });

  PROJECTS = {};

  const projectenSheet = wb.Sheets['Projecten'];

  if (projectenSheet) {
    const projecten = XLSX.utils.sheet_to_json(projectenSheet);

    for (const project of projecten) {
      if (!project.project) continue;

      PROJECTS[project.project] = {
        plaats: project.plaats || project.project,
        lat: Number(project.lat),
        lon: Number(project.lon),
        radiusKm: Number(project.radiusKm) || 3
      };
    }
  }

  const sheet =
    wb.Sheets['Trackers'] ||
    wb.Sheets[wb.SheetNames[0]];

  const rows = XLSX.utils.sheet_to_json(sheet);

  trackers = rows.map((r, index) => {
    const lat = r.lat === '' || r.lat == null
      ? NaN
      : Number(r.lat);

    const lon = r.lon === '' || r.lon == null
      ? NaN
      : Number(r.lon);

    const item = {
      id: String(
        r.id || `RM-TRK-${String(index + 1).padStart(4, '0')}`
      ),
      devEui: String(r.devEui || ''),
      materiaal: String(r.materiaal || 'Niet gekoppeld'),
      type: String(r.type || 'Onbekend'),
      project: String(r.project || 'Onbekend'),
      locatieNaam: String(r.locatieNaam || 'Onbekend'),
      lat,
      lon,
      laatstBijgewerkt: r.laatstBijgewerkt || null,
      batterijPct:
        r.batterijPct === undefined || r.batterijPct === ''
          ? null
          : Number(r.batterijPct),
      batterijSpanning:
        r.batterijSpanning === undefined || r.batterijSpanning === ''
          ? null
          : Number(r.batterijSpanning)
    };

    item.history = parseHistory(r.historyJson, item);

    return evaluateTrackerStatus(item);
  });

  if (!trackers.some(t => t.id === selectedId)) {
    selectedId = trackers[0]?.id || null;
  }

  state.page = 1;

  populateOptions();
  renderAll();

  const subtitle = document.getElementById('header-subtitle');

  if (subtitle) {
    subtitle.textContent =
      `Live locaties van ${trackers.length.toLocaleString('nl-NL')} trackers`;
  }

  dataBanner.classList.add('hidden');
}

document.getElementById('btn-import').addEventListener('click', () => {
  excelFileInput.click();
});

excelFileInput.addEventListener('change', async e => {
  const file = e.target.files?.[0];

  if (!file) return;

  try {
    await loadWorkbookFromArrayBuffer(await file.arrayBuffer());
  } catch (error) {
    showDataBanner(
      `Excel kon niet worden ingelezen: ${error.message}`,
      true
    );
  } finally {
    excelFileInput.value = '';
  }
});

async function loadDefaultExcel() {
  try {
    const response = await fetch(
      'data/trackers.xlsx',
      { cache: 'no-store' }
    );

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const buffer = await response.arrayBuffer();

    await loadWorkbookFromArrayBuffer(buffer);
  } catch (error) {
    showDataBanner(
      `Kon trackers.xlsx niet laden: ${error.message}`,
      true
    );
  }
}

// --------------------------------------------------
// LOGIN
// --------------------------------------------------

const loginScreen = document.getElementById('login-screen');
const appShell = document.getElementById('app-shell');

const loginPhoneForm = document.getElementById('login-phone-form');
const loginOtpForm = document.getElementById('login-otp-form');

const loginPhoneInput = document.getElementById('login-phone');
const loginOtpInput = document.getElementById('login-otp');

const loginError = document.getElementById('login-error');
const loginSmsToast = document.getElementById('login-sms-toast');
const qrSetupBox = document.getElementById('qr-setup-box');

const loginQrImg = document.getElementById('login-qr-img');
const loginQrSecret = document.getElementById('login-qr-secret');

let activePhone = '';
let dataLoaded = false;
let refreshTimer = null;

function showLoginError(message) {
  loginError.textContent = message;
  loginError.classList.remove('hidden');
}

function clearLoginMessages() {
  loginError.classList.add('hidden');
  loginSmsToast.classList.add('hidden');
}

function enterDashboard() {
  loginScreen.classList.add('hidden');
  appShell.classList.remove('hidden');

  setTimeout(() => map.invalidateSize(), 50);

  if (!dataLoaded) {
    dataLoaded = true;
    loadDefaultExcel();
  }

  // Elke 30 seconden nieuwe trackers.xlsx ophalen
  if (!refreshTimer) {
    refreshTimer = setInterval(() => {
      if (!appShell.classList.contains('hidden')) {
        loadDefaultExcel();
      }
    }, 30000);
  }
}

async function startAuth(showQr = false) {
  clearLoginMessages();

  try {
    const response = await fetch('/api/auth/start', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        phone: activePhone || loginPhoneInput.value,
        showQr
      })
    });

    const data = await response.json();

    if (!response.ok || !data.ok) {
      showLoginError(data.error || 'Inloggen geweigerd.');
      return;
    }

    activePhone = data.phone;

    loginPhoneForm.classList.add('hidden');
    loginOtpForm.classList.remove('hidden');

    if (data.qrDataUrl) {
      loginQrImg.src = data.qrDataUrl;
      loginQrSecret.textContent = data.manualSecret || '';
      qrSetupBox.classList.remove('hidden');
    } else {
      qrSetupBox.classList.add('hidden');
      loginSmsToast.textContent =
        'Voer de code uit je Authenticator-app in.';
      loginSmsToast.classList.remove('hidden');
    }

    loginOtpInput.value = '';
    loginOtpInput.focus();
  } catch (error) {
    showLoginError('Kan de authenticatieserver niet bereiken.');
  }
}

loginPhoneForm.addEventListener('submit', event => {
  event.preventDefault();

  activePhone = loginPhoneInput.value;
  startAuth(false);
});

document.getElementById('login-show-qr')
  .addEventListener('click', () => startAuth(true));

loginOtpForm.addEventListener('submit', async event => {
  event.preventDefault();

  try {
    const response = await fetch('/api/auth/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        phone: activePhone,
        code: loginOtpInput.value.trim()
      })
    });

    const data = await response.json();

    if (!response.ok || !data.ok) {
      showLoginError(data.error || 'Ongeldige code.');
      return;
    }

    enterDashboard();
  } catch (error) {
    showLoginError('Verificatie mislukt.');
  }
});

document.getElementById('login-back')
  .addEventListener('click', () => {
    clearLoginMessages();

    activePhone = '';
    loginOtpForm.classList.add('hidden');
    loginPhoneForm.classList.remove('hidden');
  });

document.getElementById('btn-logout')
  .addEventListener('click', async () => {
    await fetch('/api/auth/logout', {
      method: 'POST'
    });

    activePhone = '';
    dataLoaded = false;

    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }

    appShell.classList.add('hidden');
    loginScreen.classList.remove('hidden');
    loginOtpForm.classList.add('hidden');
    loginPhoneForm.classList.remove('hidden');
  });

// Bestaande sessie controleren
(async function checkSession() {
  try {
    const response = await fetch('/api/me');

    if (response.ok) {
      const data = await response.json();

      if (data.authenticated) {
        enterDashboard();
        return;
      }
    }
  } catch (error) {
    console.warn('Geen actieve sessie');
  }

  loginScreen.classList.remove('hidden');
})();
