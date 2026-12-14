const STATUS_META = {
  ok: { label: 'OK (Binnen geofence)', color: '#16a34a', priority: 4 },
  moved: { label: 'Afwijkende locatie', color: '#dc2626', priority: 1 },
  low_battery: { label: 'Batterij bijna leeg', color: '#d97706', priority: 2 },
  offline: { label: 'Lang geen signaal', color: '#6b7280', priority: 3 }
};

const PAGE_SIZE = 50;
let PROJECTS = {};
let trackers = [];
let selectedId = 'RM-TRK-0002'; // Start met Bord J16_1 (Project Zeewolde -> Haarlem)

function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function evaluateTrackerStatus(tracker, referenceNowMs = Date.now()) {
  const proj = PROJECTS[tracker.project];
  const hoursOffline = (referenceNowMs - new Date(tracker.laatstBijgewerkt).getTime()) / 3600000;

  if (proj) {
    const distKm = haversineKm(proj.lat, proj.lon, tracker.lat, tracker.lon);
    tracker.afstandKm = distKm;
    if (distKm > proj.radiusKm) {
      tracker.status = 'moved';
      tracker.melding = `Afwijkende locatie: ${distKm.toFixed(1)} km buiten geofence van ${tracker.project} (max ${proj.radiusKm} km).`;
      return tracker;
    }
  }

  if (hoursOffline > 24) {
    tracker.status = 'offline';
    tracker.melding = `Al ${Math.round(hoursOffline)} uur geen signaal ontvangen. Controleer dekking of of materiaal in berm/sloot ligt.`;
    return tracker;
  }

  if (tracker.batterijPct < 20) {
    tracker.status = 'low_battery';
    tracker.melding = `Batterij bijna leeg (${tracker.batterijPct}%). Plan vervanging/opladen in tijdens volgende onderhoudsrit.`;
    return tracker;
  }

  tracker.status = 'ok';
  tracker.melding = `Binnen projectzone ${tracker.project} (afstand ${(tracker.afstandKm || 0).toFixed(1)} km).`;
  return tracker;
}

function estimateBatteryDays(pct) {
  return Math.max(1, Math.round((pct / 100) * 365));
}

const state = {
  search: '',
  project: 'all',
  type: 'all',
  status: 'all',
  onlyExceptions: false,
  page: 1
};

// Map setup
const map = L.map('map', { preferCanvas: true }).setView([52.36, 5.35], 9);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '&copy; OpenStreetMap-bijdragers'
}).addTo(map);

// 1. Marker Clustering voor 5.000 markers (geoptimaliseerd)
const clusterGroup = L.markerClusterGroup({
  chunkedLoading: true,
  maxClusterRadius: 65,
  spiderfyOnMaxZoom: true,
  disableClusteringAtZoom: 18,
  removeOutsideVisibleBounds: true
});
map.addLayer(clusterGroup);

// 4. Projectzones (Geofence cirkels)
const geofenceLayer = L.layerGroup().addTo(map);

// 6. Historie / Broodkruimelspoor voor geselecteerde tracker
const historyLayer = L.layerGroup().addTo(map);

// DOM references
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

function formatDateTime(isoString) {
  return new Date(isoString).toLocaleString('nl-NL', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function formatHoursAgo(isoString) {
  const diffMs = Date.now() - new Date(isoString).getTime();
  const hours = Math.max(0, Math.round(diffMs / 3600000));
  if (hours < 1) return 'Zojuist';
  if (hours === 1) return '1 uur geleden';
  if (hours < 24) return `${hours} uur geleden`;
  const days = Math.floor(hours / 24);
  return `${days} dag${days > 1 ? 'en' : ''} geleden`;
}

function getBatteryColor(pct) {
  if (pct < 20) return '#d97706';
  if (pct <= 50) return '#eab308';
  return '#16a34a';
}

function populateOptions() {
  const projects = Object.keys(PROJECTS);
  projectFilter.innerHTML = '<option value="all">Alle projecten</option>';
  projects.forEach((proj) => {
    const opt = document.createElement('option');
    opt.value = proj;
    opt.textContent = proj;
    projectFilter.appendChild(opt);
  });
}

function renderGeofences() {
  geofenceLayer.clearLayers();
  if (!toggleGeofences.checked) return;

  Object.entries(PROJECTS).forEach(([name, proj]) => {
    if (state.project !== 'all' && state.project !== name) return;
    L.circle([proj.lat, proj.lon], {
      radius: proj.radiusKm * 1000,
      color: '#0f4c81',
      weight: 1.5,
      dashArray: '6 5',
      fillColor: '#3b82f6',
      fillOpacity: 0.06
    })
      .bindTooltip(`${name} (geofence: ${proj.radiusKm} km)`)
      .addTo(geofenceLayer);
  });
}

function getFilteredTrackers() {
  const q = state.search.trim().toLowerCase();
  const filtered = trackers.filter((t) => {
    if (state.onlyExceptions && t.status === 'ok') return false;
    if (state.project !== 'all' && t.project !== state.project) return false;
    if (state.type !== 'all' && t.type !== state.type) return false;
    if (state.status !== 'all' && t.status !== state.status) return false;
    if (q) {
      const haystack = `${t.materiaal} ${t.id} ${t.project} ${t.locatieNaam} ${t.type}`.toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  });

  // Bij "Alleen afwijkingen" sorteren op urgentie (verplaatst -> batterij -> offline)
  if (state.onlyExceptions) {
    filtered.sort((a, b) => STATUS_META[a.status].priority - STATUS_META[b.status].priority);
  }
  return filtered;
}

function renderKpis() {
  let ok = 0, moved = 0, lowBat = 0, offline = 0;
  for (const t of trackers) {
    if (t.status === 'ok') ok++;
    else if (t.status === 'moved') moved++;
    else if (t.status === 'low_battery') lowBat++;
    else if (t.status === 'offline') offline++;
  }

  document.getElementById('kpi-total').textContent = trackers.length.toLocaleString('nl-NL');
  document.getElementById('kpi-ok').textContent = ok.toLocaleString('nl-NL');
  document.getElementById('kpi-moved').textContent = moved.toLocaleString('nl-NL');
  document.getElementById('kpi-battery').textContent = lowBat.toLocaleString('nl-NL');
  document.getElementById('kpi-offline').textContent = offline.toLocaleString('nl-NL');

  kpiCards.forEach((card) => {
    card.classList.toggle('active', !state.onlyExceptions && card.dataset.statusFilter === state.status);
  });
}

function renderProjectSummary() {
  const stats = {};
  Object.keys(PROJECTS).forEach((p) => {
    stats[p] = { total: 0, moved: 0, low_battery: 0, offline: 0 };
  });

  for (const t of trackers) {
    const s = stats[t.project];
    if (!s) continue;
    s.total++;
    if (t.status === 'moved') s.moved++;
    else if (t.status === 'low_battery') s.low_battery++;
    else if (t.status === 'offline') s.offline++;
  }

  projectSummaryBody.innerHTML = Object.entries(stats)
    .map(([proj, s]) => {
      const radius = PROJECTS[proj].radiusKm;
      const pill = (count, statusKey, badgeClass) => {
        if (count === 0) return '<span class="summary-pill summary-pill-zero">0</span>';
        return `<button class="summary-pill ${badgeClass}" data-proj="${proj}" data-stat="${statusKey}" type="button">${count}</button>`;
      };
      return `
        <tr>
          <td><strong>${proj}</strong></td>
          <td>${radius.toFixed(1)} km</td>
          <td>${s.total.toLocaleString('nl-NL')}</td>
          <td>${pill(s.moved, 'moved', 'badge-moved')}</td>
          <td>${pill(s.low_battery, 'low_battery', 'badge-low_battery')}</td>
          <td>${pill(s.offline, 'offline', 'badge-offline')}</td>
        </tr>
      `;
    })
    .join('');

  projectSummaryBody.querySelectorAll('button[data-proj]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.onlyExceptions = false;
      state.project = btn.dataset.proj;
      state.status = btn.dataset.stat;
      state.page = 1;
      projectFilter.value = state.project;
      statusFilter.value = state.status;
      renderAll();
      const proj = PROJECTS[state.project];
      if (proj) map.setView([proj.lat, proj.lon], 11, { animate: true });
    });
  });
}

const PNG_ICON_CACHE = new Map();
const DIV_ICON_CACHE = new Map();

function precacheIconsAsPng() {
  const urls = [
    'assets/icons/J16.svg',
    'assets/icons/A01-50s.svg',
    'assets/icons/a01%20030.svg',
    'assets/icons/F01.svg',
    'assets/icons/Afzethek.svg',
    'assets/icons/Verkeersbaken.svg',
    'assets/icons/Verkeerszuil.svg'
  ];

  return Promise.all(
    urls.map(
      (url) =>
        new Promise((resolve) => {
          if (PNG_ICON_CACHE.has(url)) return resolve();
          const img = new Image();
          img.onload = () => {
            try {
              const canvas = document.createElement('canvas');
              canvas.width = 48;
              canvas.height = 48;
              const ctx = canvas.getContext('2d');
              ctx.drawImage(img, 0, 0, 48, 48);
              PNG_ICON_CACHE.set(url, canvas.toDataURL('image/png'));
            } catch {
              // Val terug op originele URL
            }
            resolve();
          };
          img.onerror = () => resolve();
          img.src = url;
        })
    )
  );
}

function getMaterialIconUrl(tracker) {
  const mat = (tracker.materiaal || '').toUpperCase();
  if (mat.includes('J16')) return 'assets/icons/J16.svg';
  if (mat.includes('A01-50')) return 'assets/icons/A01-50s.svg';
  if (mat.includes('A01') || mat.includes('030')) return 'assets/icons/a01%20030.svg';
  if (mat.includes('F05') || mat.includes('F01')) return 'assets/icons/F01.svg';
  if (mat.includes('ZUIL')) return 'assets/icons/Verkeerszuil.svg';
  if (tracker.type === 'Hek') return 'assets/icons/Afzethek.svg';
  if (tracker.type === 'Baken') return 'assets/icons/Verkeersbaken.svg';
  return 'assets/icons/J16.svg';
}

function createMaterialDivIcon(tracker, isSelected) {
  const meta = STATUS_META[tracker.status] || STATUS_META.ok;
  const svgUrl = getMaterialIconUrl(tracker);
  const iconSrc = PNG_ICON_CACHE.get(svgUrl) || svgUrl;
  const cacheKey = `${svgUrl}|${tracker.status}|${isSelected ? 1 : 0}`;
  if (DIV_ICON_CACHE.has(cacheKey)) return DIV_ICON_CACHE.get(cacheKey);

  const size = isSelected ? 36 : 30;
  const icon = L.divIcon({
    className: 'rm-marker-wrapper',
    html: `<div class="rm-map-icon ${isSelected ? 'selected' : ''}" style="border-color:${meta.color};width:${size}px;height:${size}px;"><img src="${iconSrc}" alt="${tracker.type}" /></div>`,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
    popupAnchor: [0, -size / 2]
  });
  DIV_ICON_CACHE.set(cacheKey, icon);
  return icon;
}

function renderMap(list) {
  clusterGroup.clearLayers();
  const markers = [];

  for (const t of list) {
    const isSelected = t.id === selectedId;
    const marker = L.marker([t.lat, t.lon], {
      icon: createMaterialDivIcon(t, isSelected)
    });

    marker.on('click', () => {
      const meta = STATUS_META[t.status] || STATUS_META.ok;
      marker
        .bindPopup(
          `<strong>${t.materiaal}</strong> — ${t.project}<br/>
          <small>${t.locatieNaam}</small><br/>
          Status: <strong>${meta.label}</strong><br/>
          Batterij: ${t.batterijPct}% (~${estimateBatteryDays(t.batterijPct)} dgn)`
        )
        .openPopup();
      selectedId = t.id;
      renderDetail();
      renderHistoryOnMap();
      renderTablePage(list);
    });

    markers.push(marker);
  }

  clusterGroup.addLayers(markers);
}

// 6. Teken verplaatsingshistorie (broodkruimelspoor) op kaart
function renderHistoryOnMap() {
  historyLayer.clearLayers();
  const item = trackers.find((t) => t.id === selectedId);
  if (!item || !item.history || item.history.length < 2) return;

  const latLngs = item.history.map((h) => [h.lat, h.lon]);
  L.polyline(latLngs, {
    color: '#0f4c81',
    weight: 3,
    dashArray: '6 6',
    opacity: 0.85
  }).addTo(historyLayer);

  item.history.forEach((h, idx) => {
    const isLatest = idx === item.history.length - 1;
    L.circleMarker([h.lat, h.lon], {
      radius: isLatest ? 7 : 4.5,
      color: '#0f4c81',
      weight: 2,
      fillColor: isLatest ? '#dc2626' : '#ffffff',
      fillOpacity: 1
    })
      .bindTooltip(`${idx + 1}. ${h.plaats} (${formatDateTime(h.tijd)})`)
      .addTo(historyLayer);
  });
}

function renderDetail() {
  const item = trackers.find((t) => t.id === selectedId);
  if (!item) {
    detailContent.className = 'detail-empty';
    detailContent.innerHTML = '<p>Selecteer een materiaal op de kaart of in de tabel.</p>';
    return;
  }

  const meta = STATUS_META[item.status] || STATUS_META.ok;
  const estDays = estimateBatteryDays(item.batterijPct);
  const historyHtml = (item.history || [])
    .slice()
    .reverse()
    .map(
      (h) => `
      <li>
        <span>${h.plaats}</span>
        <span class="history-time">${formatDateTime(h.tijd)}</span>
      </li>`
    )
    .join('');

  detailContent.className = 'detail-body';
  detailContent.innerHTML = `
    <div class="detail-title-row">
      <div class="detail-title-with-icon">
        <img src="${getMaterialIconUrl(item)}" alt="${item.type}" class="detail-icon" />
        <div>
          <h3 class="detail-title">${item.materiaal}</h3>
          <div class="detail-sub">${item.type} · ${item.project}</div>
        </div>
      </div>
      <span class="badge badge-${item.status}">${meta.label}</span>
    </div>

    <div class="alert-banner alert-${item.status}">
      ${item.melding}
    </div>

    <div class="detail-grid">
      <div class="detail-item">
        <div class="detail-item-label">Tracker ID</div>
        <div class="detail-item-value">${item.id}</div>
      </div>
      <div class="detail-item">
        <div class="detail-item-label">Afstand tot project</div>
        <div class="detail-item-value">${(item.afstandKm || 0).toFixed(1)} km</div>
      </div>
      <div class="detail-item">
        <div class="detail-item-label">Laatste locatie</div>
        <div class="detail-item-value">${item.locatieNaam}</div>
      </div>
      <div class="detail-item">
        <div class="detail-item-label">Laatst bijgewerkt</div>
        <div class="detail-item-value">${formatDateTime(item.laatstBijgewerkt)}</div>
      </div>
      <div class="detail-item">
        <div class="detail-item-label">Batterij &amp; restduur</div>
        <div class="detail-item-value">${item.batterijPct}% (~${estDays} dagen)</div>
      </div>
      <div class="detail-item">
        <div class="detail-item-label">Spanning</div>
        <div class="detail-item-value">${item.batterijSpanning.toFixed(2)} V</div>
      </div>
    </div>

    <div class="history-section">
      <div class="history-title">Recente verplaatsingshistorie (broodkruimelspoor)</div>
      <ul class="history-list">${historyHtml}</ul>
    </div>

    <button id="btn-focus-map" class="btn btn-secondary" type="button">
      📍 Centreer kaart op dit materiaal &amp; spoor
    </button>
  `;

  document.getElementById('btn-focus-map').addEventListener('click', () => {
    map.setView([item.lat, item.lon], 13, { animate: true });
    renderHistoryOnMap();
  });
}

function renderTablePage(list) {
  visibleCount.textContent = list.length.toLocaleString('nl-NL');
  const totalPages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  if (state.page > totalPages) state.page = totalPages;

  pageInfo.textContent = `Pagina ${state.page} van ${totalPages}`;
  pagePrev.disabled = state.page <= 1;
  pageNext.disabled = state.page >= totalPages;

  if (list.length === 0) {
    tableBody.innerHTML = '<tr><td colspan="8" style="text-align:center;color:#64748b;">Geen materialen gevonden voor deze filters.</td></tr>';
    return;
  }

  const start = (state.page - 1) * PAGE_SIZE;
  const pageItems = list.slice(start, start + PAGE_SIZE);

  tableBody.innerHTML = pageItems
    .map((t) => {
      const meta = STATUS_META[t.status] || STATUS_META.ok;
      const batColor = getBatteryColor(t.batterijPct);
      const selectedClass = t.id === selectedId ? 'selected' : '';
      return `
        <tr data-id="${t.id}" class="${selectedClass}">
          <td><strong>${t.materiaal}</strong></td>
          <td>${t.type}</td>
          <td>${t.project}</td>
          <td><code>${t.id}</code></td>
          <td>
            ${t.locatieNaam}
            <div class="coords">${t.lat.toFixed(4)}, ${t.lon.toFixed(4)}</div>
          </td>
          <td>
            ${formatDateTime(t.laatstBijgewerkt)}
            <div class="coords">${formatHoursAgo(t.laatstBijgewerkt)}</div>
          </td>
          <td>
            <div class="battery-wrap">
              <div class="battery-bar">
                <div class="battery-fill" style="width:${t.batterijPct}%;background:${batColor};"></div>
              </div>
              <span>${t.batterijPct}%</span>
            </div>
            <div class="coords">~${estimateBatteryDays(t.batterijPct)} dgn</div>
          </td>
          <td><span class="badge badge-${t.status}">${meta.label}</span></td>
        </tr>
      `;
    })
    .join('');

  tableBody.querySelectorAll('tr[data-id]').forEach((row) => {
    row.addEventListener('click', () => {
      selectedId = row.dataset.id;
      renderDetail();
      renderHistoryOnMap();
      renderTablePage(list);
      const item = trackers.find((t) => t.id === selectedId);
      if (item) {
        map.setView([item.lat, item.lon], 13, { animate: true });
      }
    });
  });
}

let currentFiltered = [];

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

// Excel-vriendelijke CSV export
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

  const escapeCsv = (val) => `"${String(val).replace(/"/g, '""')}"`;

  const lines = [
    headers.map(escapeCsv).join(';'),
    ...rows.map((t) =>
      [
        t.materiaal,
        t.type,
        t.project,
        t.id,
        t.devEui,
        t.locatieNaam,
        Number.isFinite(t.lat) ? t.lat.toFixed(6).replace('.', ',') : '',
        Number.isFinite(t.lon) ? t.lon.toFixed(6).replace('.', ',') : '',
        Number.isFinite(t.afstandKm) ? t.afstandKm.toFixed(2).replace('.', ',') : '',
        formatDateTime(t.laatstBijgewerkt),
        Number.isFinite(t.batterijPct) ? t.batterijPct : '',
        Number.isFinite(t.batterijPct) ? estimateBatteryDays(t.batterijPct) : '',
        Number.isFinite(t.batterijSpanning) ? t.batterijSpanning.toFixed(2).replace('.', ',') : '',
        (STATUS_META[t.status] || STATUS_META.ok).label,
        t.melding
      ]
        .map(escapeCsv)
        .join(';')
    )
  ];

  const csvContent = '\uFEFF' + lines.join('\r\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `rm-verkeerstechniek-trackers-${rows.length}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

// Event listeners
searchInput.addEventListener('input', (e) => {
  state.search = e.target.value;
  state.page = 1;
  renderAll();
});

projectFilter.addEventListener('change', (e) => {
  state.project = e.target.value;
  state.page = 1;
  renderAll();
});

typeFilter.addEventListener('change', (e) => {
  state.type = e.target.value;
  state.page = 1;
  renderAll();
});

statusFilter.addEventListener('change', (e) => {
  state.onlyExceptions = false;
  state.status = e.target.value;
  state.page = 1;
  renderAll();
});

toggleGeofences.addEventListener('change', renderGeofences);

kpiCards.forEach((card) => {
  card.addEventListener('click', () => {
    state.onlyExceptions = false;
    state.status = card.dataset.statusFilter;
    statusFilter.value = state.status;
    state.page = 1;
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
  const totalPages = Math.ceil(currentFiltered.length / PAGE_SIZE);
  if (state.page < totalPages) {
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

document.getElementById('btn-export').addEventListener('click', exportToCsv);

const dataBanner = document.getElementById('data-status-banner');
const excelFileInput = document.getElementById('excel-file-input');

function showDataBanner(message, isError = false) {
  dataBanner.textContent = message;
  dataBanner.classList.toggle('error', isError);
  dataBanner.classList.remove('hidden');
}

function parseHistory(rawJson, row) {
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch {
      // Negeer ongeldige JSON en val terug op huidige locatie
    }
  }
  return [
    {
      tijd: row.laatstBijgewerkt,
      plaats: row.locatieNaam,
      lat: Number(row.lat),
      lon: Number(row.lon)
    }
  ];
}

async function loadWorkbookFromArrayBuffer(buffer, sourceLabel) {
  const wb = XLSX.read(buffer, { type: 'array' });

  const projectsSheet = wb.Sheets['Projecten'];
  if (projectsSheet) {
    const projectRows = XLSX.utils.sheet_to_json(projectsSheet);
    PROJECTS = {};
    projectRows.forEach((p) => {
      if (!p.project) return;
      PROJECTS[p.project] = {
        plaats: p.plaats || p.project,
        lat: Number(p.lat),
        lon: Number(p.lon),
        radiusKm: Number(p.radiusKm) || 3.0
      };
    });
  }

  const trackersSheetName = wb.Sheets['Trackers'] ? 'Trackers' : wb.SheetNames[0];
  const rawTrackers = XLSX.utils.sheet_to_json(wb.Sheets[trackersSheetName]);
  const nowMs = Date.now();

  trackers = rawTrackers.map((r, idx) => {
    const item = {
      id: String(r.id || `RM-TRK-${String(idx + 1).padStart(4, '0')}`),
      devEui: String(r.devEui || ''),
      materiaal: String(r.materiaal || `Materiaal_${idx + 1}`),
      type: String(r.type || 'Bord'),
      project: String(r.project || 'Onbekend'),
      locatieNaam: String(r.locatieNaam || 'Onbekend'),
      lat: Number(r.lat),
      lon: Number(r.lon),
      laatstBijgewerkt: r.laatstBijgewerkt || new Date(nowMs).toISOString(),
      batterijPct: Number(r.batterijPct ?? 100),
      batterijSpanning: Number(r.batterijSpanning ?? 3.6)
    };
    item.history = parseHistory(r.historyJson, item);
    return evaluateTrackerStatus(item, nowMs);
  });

  if (!trackers.some((t) => t.id === selectedId) && trackers.length > 0) {
    selectedId = trackers[0].id;
  }

  state.page = 1;
  populateOptions();
  await precacheIconsAsPng();
  renderAll();
  const subtitleEl = document.getElementById('header-subtitle');
  if (subtitleEl) {
    subtitleEl.textContent = `Live locaties van ${trackers.length.toLocaleString('nl-NL')} trackers`;
  }
  dataBanner.classList.add('hidden');
}

document.getElementById('btn-import').addEventListener('click', () => {
  excelFileInput.click();
});

excelFileInput.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const buffer = await file.arrayBuffer();
    loadWorkbookFromArrayBuffer(buffer, file.name);
  } catch (err) {
    showDataBanner(`Kon Excel-bestand niet inlezen: ${err.message}`, true);
  } finally {
    excelFileInput.value = '';
  }
});

async function loadDefaultExcel() {
  showDataBanner('Excel-bestand (data/trackers.xlsx) wordt geladen...');
  try {
    const response = await fetch('data/trackers.xlsx');
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const buffer = await response.arrayBuffer();
    loadWorkbookFromArrayBuffer(buffer, 'data/trackers.xlsx');
  } catch (err) {
    showDataBanner(
      'Kon data/trackers.xlsx niet automatisch laden (open via http://localhost:8080 of kies het bestand handmatig via "📂 Laad Excel (.xlsx)").',
      true
    );
  }
}

// Gratis Server-Side SSO + TOTP (alleen 0683143242 toegestaan)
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

function showLoginError(msg) {
  loginError.textContent = msg;
  loginError.classList.remove('hidden');
}

function clearLoginMessages() {
  loginError.classList.add('hidden');
  loginSmsToast.classList.add('hidden');
}

function enterDashboard(phone) {
  loginScreen.classList.add('hidden');
  appShell.classList.remove('hidden');
  setTimeout(() => map.invalidateSize(), 50);

  if (!dataLoaded) {
    dataLoaded = true;
    if (window.rmLiveStart) window.rmLiveStart();
    else loadDefaultExcel();
  }
}

  async function startAuth(showQr = false) {
    clearLoginMessages();
    try {
      const res = await fetch('/api/auth/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: activePhone || loginPhoneInput.value, showQr })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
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
          loginSmsToast.textContent = `Voer de 6-cijferige code in uit je Authenticator-app voor ${data.phone}.`;
          loginSmsToast.classList.remove('hidden');
        }

        loginOtpInput.value = '';
        loginOtpInput.focus();
      } catch {
        showLoginError('Kan geen verbinding maken met de authenticatieserver.');
      }
    }

    loginPhoneForm.addEventListener('submit', (e) => {
      e.preventDefault();
      activePhone = loginPhoneInput.value;
      startAuth(false);
    });

      document.getElementById('login-show-qr').addEventListener('click', () => {
        startAuth(true);
      });

      loginOtpForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        loginError.classList.add('hidden');
          try {
            const res = await fetch('/api/auth/verify', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ phone: activePhone, code: loginOtpInput.value.trim() })
            });
            const data = await res.json();
            if (!res.ok || !data.ok) {
              showLoginError(data.error || 'Ongeldige code.');
              return;
            }
            enterDashboard(data.phone);
          } catch {
            showLoginError('Verificatie mislukt door verbindingsfout.');
          }
        });

      document.getElementById('login-back').addEventListener('click', () => {
        clearLoginMessages();
        activePhone = '';
        qrSetupBox.classList.add('hidden');
        loginOtpForm.classList.add('hidden');
        loginPhoneForm.classList.remove('hidden');
      });

        document.getElementById('btn-logout').addEventListener('click', async () => {
          await fetch('/api/auth/logout', { method: 'POST' });
          activePhone = '';
          clearLoginMessages();
          qrSetupBox.classList.add('hidden');
          loginOtpForm.classList.add('hidden');
          loginPhoneForm.classList.remove('hidden');
          loginPhoneInput.value = '';
          if (window.rmLiveStop) window.rmLiveStop();
          appShell.classList.add('hidden');
          loginScreen.classList.remove('hidden');
        });

        // Init: controleer bestaande server-sessie zonder login-scherm te flitsen
        (async function checkSession() {
          try {
            const res = await fetch('/api/me');
            if (res.ok) {
              const data = await res.json();
              if (data.authenticated) {
                enterDashboard(data.phone);
                return;
              }
            }
          } catch {
            // Nog niet ingelogd
          }
          loginScreen.classList.remove('hidden');
        })();
