const STATUS_META = {
  ok: { label: 'OK (Binnen geofence)', color: '#16a34a', priority: 4 },
  moved: { label: 'Afwijkende locatie', color: '#dc2626', priority: 1 },
  low_battery: { label: 'Batterij bijna leeg', color: '#d97706', priority: 2 },
  offline: { label: 'Lang geen signaal', color: '#6b7280', priority: 3 }
};

const PAGE_SIZE = 50;
// Vrij bewerkbare namen en IDs mogen nooit als HTML worden geïnterpreteerd.
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) =>
    ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[ch]);
}
let PROJECTS = {};
let trackers = [];
let selectedId = null;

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
  const proj = tracker.project ? PROJECTS[tracker.project] : null;
  const hasGps =
    tracker.lat != null &&
    tracker.lon != null &&
    Number.isFinite(Number(tracker.lat)) &&
    Number.isFinite(Number(tracker.lon));

  tracker.hasGps = hasGps;
  if (!hasGps) {
    tracker.locatieNaam = 'Locatie onbekend';
    tracker.afstandKm = null;
  }

  if (!tracker.laatstBijgewerkt) {
    tracker.status = 'offline';
    tracker.melding = 'Nog geen TTN-contact ontvangen (Locatie onbekend).';
    return tracker;
  }

  const hoursOffline = (referenceNowMs - new Date(tracker.laatstBijgewerkt).getTime()) / 3600000;

  if (proj && hasGps) {
    const distKm = haversineKm(proj.lat, proj.lon, Number(tracker.lat), Number(tracker.lon));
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

  if (tracker.batterijPct != null && tracker.batterijPct < 20) {
    tracker.status = 'low_battery';
    tracker.melding = `Batterij bijna leeg (${tracker.batterijPct}%). Plan vervanging/opladen in tijdens volgende onderhoudsrit.`;
    return tracker;
  }

  tracker.status = 'ok';
  if (!hasGps) {
    tracker.melding = 'TTN-contact actief, nog geen geldige GPS-fix (Locatie onbekend).';
  } else if (proj) {
    tracker.melding = `Binnen projectzone ${tracker.project} (afstand ${(tracker.afstandKm || 0).toFixed(1)} km).`;
  } else {
    tracker.melding = 'Niet toegewezen aan een project.';
  }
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
  health: 'all',
  onlyExceptions: false,
  page: 1
};

// Map setup
const map = L.map('map', { preferCanvas: true }).setView([52.36, 5.35], 9);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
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
  if (!isoString) return 'Nog geen contact';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return 'Onbekend tijdstip';
  return date.toLocaleString('nl-NL', {
    timeZone: 'Europe/Amsterdam',
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit'
  });
}

function formatHoursAgo(isoString) {
  if (!isoString) return 'Wacht op eerste uplink';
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
    if (state.health !== 'all' && t.ttnHealth !== state.health) return false;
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

  const entries = Object.entries(stats);
  if (entries.length === 0) {
    projectSummaryBody.innerHTML =
      '<tr><td colspan="8" style="text-align:center;color:#64748b;">Nog geen projecten of trackers geladen.</td></tr>';
    return;
  }

  projectSummaryBody.innerHTML = entries
    .map(([proj, s]) => {
      const pMeta = PROJECTS[proj];
      const radius = pMeta.radiusKm;
      const statusBadge =
        pMeta.status === 'Afgerond'
          ? '<span class="badge badge-offline">Afgerond</span>'
          : '<span class="badge badge-ok">Actief</span>';
      const pill = (count, statusKey, badgeClass) => {
        if (count === 0) return '<span class="summary-pill summary-pill-zero">0</span>';
        return `<button class="summary-pill ${badgeClass}" data-proj="${proj}" data-stat="${statusKey}" type="button">${count}</button>`;
      };
      return `
        <tr>
          <td><code>${pMeta.projectNumber || '-'}</code></td>
          <td><strong>${proj}</strong> ${statusBadge}</td>
          <td>${pMeta.plaats || proj} · ${radius.toFixed(1)} km</td>
          <td>${s.total.toLocaleString('nl-NL')}</td>
          <td>${pill(s.moved, 'moved', 'badge-moved')}</td>
          <td>${pill(s.low_battery, 'low_battery', 'badge-low_battery')}</td>
          <td>${pill(s.offline, 'offline', 'badge-offline')}</td>
          <td>
            ${
              currentUser && currentUser.role === 'viewer'
                ? '<span class="coords">Alleen lezen</span>'
                : `<button class="btn btn-ghost btn-sm btn-manage-proj" data-manage-proj="${proj}" type="button">
                     Beheren
                   </button>`
            }
          </td>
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

  projectSummaryBody.querySelectorAll('button[data-manage-proj]').forEach((btn) => {
    btn.addEventListener('click', () => openProjectManageModal(btn.dataset.manageProj));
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
  const mat = `${tracker.materiaal || ''} ${tracker.bordcode || ''}`.toUpperCase();
  if (mat.includes('J16')) return 'assets/icons/J16.svg';
  if (mat.includes('A01-50')) return 'assets/icons/A01-50s.svg';
  if (mat.includes('A01') || mat.includes('030')) return 'assets/icons/a01%20030.svg';
  if (mat.includes('F05') || mat.includes('F01')) return 'assets/icons/F01.svg';
  if (mat.includes('ZUIL') || tracker.type === 'Verkeerszuil') return 'assets/icons/Verkeerszuil.svg';
  if (tracker.type === 'Hek' || tracker.type === 'Afzethek') return 'assets/icons/Afzethek.svg';
  if (tracker.type === 'Baken' || tracker.type === 'Verkeersbaken') return 'assets/icons/Verkeersbaken.svg';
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
    if (!t.hasGps) continue;
    const isSelected = t.id === selectedId;
    const marker = L.marker([t.lat, t.lon], {
      icon: createMaterialDivIcon(t, isSelected)
    });

    marker.on('click', () => {
      const meta = STATUS_META[t.status] || STATUS_META.ok;
      const batLabel = t.batterijPct != null ? `${t.batterijPct}% (~${estimateBatteryDays(t.batterijPct)} dgn)` : 'Onbekend';
      marker
        .bindPopup(
          `<strong>${t.materiaal}</strong> — ${t.project || 'Niet toegewezen'}<br/>
          <small>${t.locatieNaam || 'Locatie onbekend'}</small><br/>
          Status: <strong>${meta.label}</strong><br/>
          Batterij: ${batLabel}`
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
    detailContent.innerHTML =
      trackers.length === 0
        ? '<p>Nog geen trackerdata geladen. Gebruik <strong>Laad Excel (.xlsx)</strong> om echte gegevens in te laden.</p>'
        : '<p>Selecteer een materiaal op de kaart of in de tabel.</p>';
    return;
  }

  const meta = STATUS_META[item.status] || STATUS_META.ok;
  const hasBat = item.batterijPct != null;
  const estDays = hasBat ? estimateBatteryDays(item.batterijPct) : null;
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

  const assignHtml = (item.assignments || [])
    .map(
      (a) => `
      <li>
        <span>${a.projectName} (${a.projectNumber || '-'}) — ${a.note || 'Koppeling'}</span>
        <span class="history-time">${formatDateTime(a.assignedAt)}</span>
      </li>`
    )
    .join('');

  detailContent.className = 'detail-body';
  detailContent.innerHTML = `
    <div class="detail-title-row">
      <div class="detail-title-with-icon">
        <img src="${getMaterialIconUrl(item)}" alt="${item.type}" class="detail-icon" />
        <div>
          <h3 class="detail-title">${escapeHtml(item.materiaal)}</h3>
          <div class="detail-sub">${escapeHtml(item.type)} · ${escapeHtml(item.project || 'Niet toegewezen')}</div>
        </div>
      </div>
      <span class="badge badge-${item.status}">${meta.label}</span>
    </div>

    <div class="alert-banner alert-${item.status}">
      ${item.melding}
    </div>

    <div class="detail-grid">
      <div class="detail-item">
        <div class="detail-item-label">Materiaal-ID / DevEUI</div>
        <div class="detail-item-value">${escapeHtml(item.id)}<br/><small style="color:#64748b;">${escapeHtml(item.devEui || '-')}</small></div>
      </div>
      <div class="detail-item">
        <div class="detail-item-label">Afstand tot project</div>
        <div class="detail-item-value">${item.afstandKm != null ? `${item.afstandKm.toFixed(1)} km` : '-'}</div>
      </div>
      <div class="detail-item">
        <div class="detail-item-label">Laatste GPS-locatie</div>
        <div class="detail-item-value">${
          item.hasGps ? `${item.locatieNaam}<br/><small style="color:#64748b;">${Number(item.lat).toFixed(5)}, ${Number(item.lon).toFixed(5)}</small>` : 'Locatie onbekend'
        }</div>
      </div>
      <div class="detail-item">
        <div class="detail-item-label">Laatste TTN-contact</div>
        <div class="detail-item-value">${formatDateTime(item.laatstBijgewerkt)}</div>
      </div>
      <div class="detail-item">
        <div class="detail-item-label">Batterij &amp; restduur</div>
        <div class="detail-item-value">${hasBat ? `${item.batterijPct}% (~${estDays} dagen)` : 'Onbekend'}</div>
      </div>
      <div class="detail-item">
        <div class="detail-item-label">Spanning</div>
        <div class="detail-item-value">${item.batterijSpanning != null ? `${Number(item.batterijSpanning).toFixed(2)} V` : '-'}</div>
      </div>
    </div>

    <div class="history-section">
      <div class="history-title">Recente verplaatsingshistorie</div>
      <ul class="history-list">${historyHtml || '<li><span>Nog geen GPS-historie</span></li>'}</ul>
    </div>

    <div class="history-section">
      <div class="history-title">Project- &amp; koppelgeschiedenis</div>
      <ul class="history-list">${assignHtml || '<li><span>Nog geen projectkoppelingen</span></li>'}</ul>
    </div>

    ${item.registered && currentUser?.role !== 'viewer' ? '<button id="btn-edit-tracker" class="btn btn-primary" type="button">Tracker bewerken</button>' : ''}
    <button id="btn-focus-map" class="btn btn-secondary" type="button" ${item.hasGps ? '' : 'disabled'}>
      Centreer kaart op dit materiaal &amp; spoor
    </button>
  `;

  document.getElementById('btn-edit-tracker')?.addEventListener('click', () => openTrackerEditModal(item.id));
  document.getElementById('btn-focus-map').addEventListener('click', () => {
    if (!item.hasGps) return;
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
      const hasBat = t.batterijPct != null;
      const batColor = hasBat ? getBatteryColor(t.batterijPct) : '#94a3b8';
      const selectedClass = t.id === selectedId ? 'selected' : '';
      return `
        <tr data-id="${escapeHtml(t.id)}" class="${selectedClass}">
          <td><strong>${escapeHtml(t.materiaal)}</strong></td>
          <td>${escapeHtml(t.type)}</td>
          <td>${t.project ? escapeHtml(t.project) : '<span class="coords">Niet toegewezen</span>'}</td>
          <td><code>${escapeHtml(t.id)}</code><div class="coords">${escapeHtml(t.devEui || '')}</div></td>
          <td>
            ${t.hasGps ? t.locatieNaam : 'Locatie onbekend'}
            <div class="coords">${t.hasGps ? `${Number(t.lat).toFixed(4)}, ${Number(t.lon).toFixed(4)}` : 'Geen GPS-fix'}</div>
          </td>
          <td>
            ${formatDateTime(t.laatstBijgewerkt)}
            <div class="coords">${formatHoursAgo(t.laatstBijgewerkt)}</div>
          </td>
          <td>
            ${
              hasBat
                ? `<div class="battery-wrap">
                    <div class="battery-bar">
                      <div class="battery-fill" style="width:${t.batterijPct}%;background:${batColor};"></div>
                    </div>
                    <span>${t.batterijPct}%</span>
                  </div>
                  <div class="coords">~${estimateBatteryDays(t.batterijPct)} dgn</div>`
                : '<span class="coords">Onbekend</span>'
            }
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
      if (item && item.hasGps) {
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
    'Bordcode',
    'Project',
    'Opmerkingen',
    'Tracker ID',
    'LoRa DevEUI',
    'Laatst bekende locatie',
    'Latitude',
    'Longitude',
    'Afstand tot project (km)',
    'Laatst bijgewerkt',
    'TTN-verbinding',
    'Laatste echte TTN-contact',
    'Laatste bevestigde verplaatsing (m)',
    'Tijdstip laatste verplaatsing',
    'Buiten projectzone',
    'Batterij (%)',
    'Geschatte restduur (dagen)',
    'Spanning (V) — ongekalibreerd',
    'Batterijstatus (indicatief)',
    'Status',
    'Melding'
  ];

  // Voorkom dat Excel opmerkingen of materiaalnamen als formule uitvoert.
  const escapeCsv = (val) => {
    const value = String(val ?? '');
    const safe = /^\s*[=+@-]/.test(value) ? "'" + value : value;
    return '"' + safe.replace(/"/g, '""') + '"';
  };

  const lines = [
    headers.map(escapeCsv).join(';'),
    ...rows.map((t) =>
      [
        t.materiaal,
        t.type,
        t.bordcode || '',
        t.project || 'Niet toegewezen',
        t.notes || '',
        t.id,
        t.devEui,
        t.hasGps ? (t.locatieNaam || 'Locatie onbekend') : 'Locatie onbekend',
        t.hasGps && t.lat != null && Number.isFinite(Number(t.lat)) ? Number(t.lat).toFixed(6).replace('.', ',') : '',
        t.hasGps && t.lon != null && Number.isFinite(Number(t.lon)) ? Number(t.lon).toFixed(6).replace('.', ',') : '',
        t.afstandKm != null && Number.isFinite(Number(t.afstandKm)) ? Number(t.afstandKm).toFixed(2).replace('.', ',') : '',
        formatDateTime(t.laatstBijgewerkt),
        t.ttnHealth === 'active' ? 'Actief' : t.ttnHealth === 'inactive' ? 'Inactief' : 'Onbekend',
        t.lastTtnContact ? formatDateTime(t.lastTtnContact) : 'Nog nooit',
        Number.isFinite(t.lastMovementMeters) ? t.lastMovementMeters : '',
        t.lastMovementAt ? formatDateTime(t.lastMovementAt) : '',
        t.geofenceAlert ? 'JA' : 'NEE',
        t.batterijPct != null && Number.isFinite(Number(t.batterijPct)) ? Number(t.batterijPct) : '',
        t.batterijPct != null && Number.isFinite(Number(t.batterijPct)) ? estimateBatteryDays(Number(t.batterijPct)) : '',
        t.batterijSpanning != null && Number.isFinite(Number(t.batterijSpanning)) ? Number(t.batterijSpanning).toFixed(2).replace('.', ',') : '',
        t.batterijStatus || 'Onbekend',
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
  state.health = 'all';
  document.getElementById('health-filter').value = 'all';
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

async function applyDataset(loadedProjects, loadedTrackers) {
  PROJECTS = loadedProjects || {};
  const nowMs = Date.now();
  trackers = (loadedTrackers || []).map((t) => evaluateTrackerStatus({ ...t }, nowMs));

  if (!trackers.some((t) => t.id === selectedId)) {
    selectedId = trackers.length > 0 ? trackers[0].id : null;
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

async function loadWorkbookFromArrayBuffer(buffer) {
  const wb = XLSX.read(buffer, { type: 'array' });
  const parsedProjects = {};

  const projectsSheet = wb.Sheets['Projecten'];
  if (projectsSheet) {
    const projectRows = XLSX.utils.sheet_to_json(projectsSheet);
    projectRows.forEach((p) => {
      if (!p.project) return;
      parsedProjects[p.project] = {
        plaats: p.plaats || p.project,
        lat: Number(p.lat),
        lon: Number(p.lon),
        radiusKm: Number(p.radiusKm) || 3.0
      };
    });
  }

  const trackersSheetName = wb.Sheets['Trackers'] ? 'Trackers' : wb.SheetNames[0];
  const rawTrackers = XLSX.utils.sheet_to_json(wb.Sheets[trackersSheetName]);
  const parsedTrackers = rawTrackers.map((r, idx) => {
    const item = {
      id: String(r.id || `RM-TRK-${String(idx + 1).padStart(4, '0')}`),
      devEui: String(r.devEui || ''),
      materiaal: String(r.materiaal || `Materiaal_${idx + 1}`),
      type: String(r.type || 'Bord'),
      bordcode: String(r.bordcode || ''),
      notes: r.notes == null ? undefined : String(r.notes),
      project: String(r.project || 'Onbekend'),
      locatieNaam: String(r.locatieNaam || 'Onbekend'),
      // Import mag geen live contact, GPS-fix of batterijstatus verzinnen.
      lat: r.lat == null || r.lat === '' ? null : Number(r.lat),
      lon: r.lon == null || r.lon === '' ? null : Number(r.lon),
      laatstBijgewerkt: r.laatstBijgewerkt || null,
      batterijPct: r.batterijPct == null || r.batterijPct === '' ? null : Number(r.batterijPct),
      batterijSpanning: r.batterijSpanning == null || r.batterijSpanning === '' ? null : Number(r.batterijSpanning)
    };
    item.history = parseHistory(r.historyJson, item);
    return item;
  });

  // Sla op in SQLite database
  const saveRes = await fetch('/api/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projects: parsedProjects, trackers: parsedTrackers })
  });
  if (!saveRes.ok) {
    const err = await saveRes.json().catch(() => ({}));
    throw new Error(err.error || `HTTP ${saveRes.status}`);
  }

  await loadFromDatabase();
}

document.getElementById('btn-import').addEventListener('click', () => {
  excelFileInput.click();
});

excelFileInput.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    showDataBanner(`Excel (${file.name}) wordt opgeslagen in SQLite...`);
    const buffer = await file.arrayBuffer();
    await loadWorkbookFromArrayBuffer(buffer);
  } catch (err) {
    showDataBanner(`Kon Excel-bestand niet opslaan in database: ${err.message}`, true);
  } finally {
    excelFileInput.value = '';
  }
});

async function loadFromDatabase() {
  if (typeof window.rmLiveRefresh === 'function') {
    await window.rmLiveRefresh();
    return;
  }
  showDataBanner('Trackerdata wordt geladen uit SQLite-database...');
  try {
    const response = await fetch('/api/data');
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    await applyDataset(data.projects, data.trackers);
  } catch (err) {
    showDataBanner(`Kon SQLite-database niet laden: ${err.message}`, true);
  }
}

// Gratis Server-Side SSO + TOTP (met 14-dagen onthouden telefoonnummer & Admin-beheer)
const REMEMBER_STORAGE_KEY = 'rm_remembered_phone_v1';
const REMEMBER_DAYS_MS = 14 * 24 * 60 * 60 * 1000;

const loginScreen = document.getElementById('login-screen');
const appShell = document.getElementById('app-shell');
const loginPhoneForm = document.getElementById('login-phone-form');
const loginOtpForm = document.getElementById('login-otp-form');
const loginPhoneInput = document.getElementById('login-phone');
const loginOtpInput = document.getElementById('login-otp');
const otpDigits = Array.from(document.querySelectorAll('.otp-digit'));
const loginError = document.getElementById('login-error');
const qrSetupBox = document.getElementById('qr-setup-box');
const loginQrImg = document.getElementById('login-qr-img');
const loginQrSecret = document.getElementById('login-qr-secret');
const btnAdminUsers = document.getElementById('btn-admin-users');

let activePhone = '';
let activationCode = ''; // One-time administrator invitation for first Authenticator setup
let currentUser = null;
let dataLoaded = false;

function getCookieValue(name) {
  const match = document.cookie
    .split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : null;
}

function saveRememberedPhone(phone) {
  try {
    localStorage.setItem(
      REMEMBER_STORAGE_KEY,
      JSON.stringify({ phone, expiresAt: Date.now() + REMEMBER_DAYS_MS })
    );
  } catch {
    // Negeer opslagfouten
  }
}

function getRememberedPhone() {
  try {
    const raw = localStorage.getItem(REMEMBER_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed.phone && parsed.expiresAt && Date.now() < parsed.expiresAt) {
        return parsed.phone;
      }
      localStorage.removeItem(REMEMBER_STORAGE_KEY);
    }
  } catch {
    // Negeer parsefouten
  }
  return getCookieValue('rm_remembered_phone');
}

function clearRememberedPhone() {
  try {
    localStorage.removeItem(REMEMBER_STORAGE_KEY);
  } catch {
    // Negeer
  }
  document.cookie = 'rm_remembered_phone=; Path=/; Max-Age=0; SameSite=Lax';
}

function showLoginError(msg) {
  loginError.textContent = msg;
  loginError.classList.remove('hidden');
}

function clearLoginMessages() {
  loginError.classList.add('hidden');
}

function enterDashboard(user) {
  currentUser = user;
  if (user && user.phone) saveRememberedPhone(user.phone);
  const isViewer = user && user.role === 'viewer';
  btnAdminUsers.classList.toggle('hidden', !user || user.role !== 'admin');
  document.getElementById('btn-new-project').classList.toggle('hidden', isViewer);
  document.getElementById('btn-new-tracker').classList.toggle('hidden', isViewer);
  document.getElementById('btn-import').classList.toggle('hidden', isViewer);
  loginScreen.classList.add('hidden');
  appShell.classList.remove('hidden');
  setTimeout(() => map.invalidateSize(), 50);

  if (window.rmLiveStart) window.rmLiveStart();
  if (window.rmTrackerDiscoveryStart && !isViewer) window.rmTrackerDiscoveryStart();
  dataLoaded = true;
}

async function startAuth(isRememberedAuto = false) {
  clearLoginMessages();
  try {
    const res = await fetch('/api/auth/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: activePhone || loginPhoneInput.value, activationCode: activationCode || undefined })
    });
    const data = await res.json();
    if (res.status === 428 && !activationCode) {
      // The old localhost version displayed the secret to anyone knowing the phone.
      // Cloud enrollment requires a one-use invitation instead.
      const entered = window.prompt('Eerste keer inloggen? Vraag de beheerder om de eenmalige activatiecode:');
      if (entered && entered.trim()) { activationCode = entered.trim(); return startAuth(false); }
    }
    if (!res.ok || !data.ok) {
      if (isRememberedAuto) {
        clearRememberedPhone();
        loginPhoneForm.classList.remove('hidden');
        loginOtpForm.classList.add('hidden');
      } else {
        showLoginError(data.error || 'Inloggen geweigerd.');
      }
      return;
    }

    activePhone = data.phone;
    loginPhoneInput.value = data.phone;
    loginPhoneForm.classList.add('hidden');
    loginOtpForm.classList.remove('hidden');

    if (data.qrDataUrl) {
      loginQrImg.src = data.qrDataUrl;
      loginQrSecret.textContent = data.manualSecret || '';
      qrSetupBox.classList.remove('hidden');
    } else {
      qrSetupBox.classList.add('hidden');
    }

    clearOtpInputs();
  } catch {
    showLoginError('Kan geen verbinding maken met de authenticatieserver.');
  }
}

function syncOtpValue() {
  const code = otpDigits.map((el) => el.value).join('');
  loginOtpInput.value = code;
  otpDigits.forEach((el) => el.classList.toggle('filled', el.value.length > 0));
  return code;
}

function clearOtpInputs() {
  otpDigits.forEach((el) => {
    el.value = '';
    el.classList.remove('filled');
  });
  loginOtpInput.value = '';
  if (otpDigits[0]) otpDigits[0].focus();
}

otpDigits.forEach((input, idx) => {
  input.addEventListener('input', (e) => {
    const digits = e.target.value.replace(/\D/g, '');
    if (digits.length > 1) {
      digits.slice(0, otpDigits.length).split('').forEach((d, i) => {
        if (otpDigits[i]) otpDigits[i].value = d;
      });
      const focusIdx = Math.min(digits.length, otpDigits.length - 1);
      otpDigits[focusIdx].focus();
    } else {
      input.value = digits;
      if (digits && idx < otpDigits.length - 1) {
        otpDigits[idx + 1].focus();
      }
    }
    syncOtpValue();
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Backspace' && !input.value && idx > 0) {
      otpDigits[idx - 1].value = '';
      otpDigits[idx - 1].focus();
      syncOtpValue();
    } else if (e.key === 'ArrowLeft' && idx > 0) {
      otpDigits[idx - 1].focus();
    } else if (e.key === 'ArrowRight' && idx < otpDigits.length - 1) {
      otpDigits[idx + 1].focus();
    }
  });

  input.addEventListener('paste', (e) => {
    e.preventDefault();
    const pasted = (e.clipboardData || window.clipboardData).getData('text').replace(/\D/g, '').slice(0, 6);
    if (!pasted) return;
    pasted.split('').forEach((d, i) => {
      if (otpDigits[i]) otpDigits[i].value = d;
    });
    const focusIdx = Math.min(pasted.length, otpDigits.length - 1);
    otpDigits[focusIdx].focus();
    syncOtpValue();
  });
});

function showLoginScreen() {
  if (window.rmLiveStop) window.rmLiveStop();
  if (window.rmTrackerDiscoveryStop) window.rmTrackerDiscoveryStop();
  dataLoaded = false;
  appShell.classList.add('hidden');
  loginScreen.classList.remove('hidden');
  clearLoginMessages();

  const remembered = getRememberedPhone();
  if (remembered) {
    activePhone = remembered;
    loginPhoneInput.value = remembered;
    startAuth(true);
  } else {
    activePhone = '';
    qrSetupBox.classList.add('hidden');
    loginOtpForm.classList.add('hidden');
    loginPhoneForm.classList.remove('hidden');
    loginPhoneInput.value = '';
  }
}

loginPhoneForm.addEventListener('submit', (e) => {
  e.preventDefault();
  activePhone = loginPhoneInput.value;
  startAuth(false);
});

loginOtpForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  loginError.classList.add('hidden');
  const code = syncOtpValue();
  if (code.length !== 6) {
    showLoginError('Vul alle 6 cijfers van je Authenticator-code in.');
    return;
  }
  try {
    const res = await fetch('/api/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: activePhone, code, activationCode: activationCode || undefined })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      showLoginError(data.error || 'Ongeldige code.');
      return;
    }
    activationCode = '';
    enterDashboard({ phone: data.phone, name: data.name, role: data.role });
  } catch {
    showLoginError('Verificatie mislukt door verbindingsfout.');
  }
});

document.getElementById('login-back').addEventListener('click', () => {
  clearRememberedPhone();
  clearLoginMessages();
  activePhone = '';
  activationCode = '';
  qrSetupBox.classList.add('hidden');
  loginOtpForm.classList.add('hidden');
  loginPhoneForm.classList.remove('hidden');
  loginPhoneInput.value = '';
  loginPhoneInput.focus();
});

document.getElementById('btn-logout').addEventListener('click', async () => {
  await fetch('/api/auth/logout', { method: 'POST' });
  currentUser = null;
  showLoginScreen();
});

// Init: controleer bestaande server-sessie zonder login-scherm te flitsen
(async function checkSession() {
  try {
    const res = await fetch('/api/me');
    if (res.ok) {
      const data = await res.json();
      if (data.authenticated) {
        enterDashboard({ phone: data.phone, name: data.name, role: data.role });
        return;
      }
    }
  } catch {
    // Nog niet ingelogd
  }
  showLoginScreen();
})();

// ============================================================================
// US-01, US-02, US-03: Project- en Trackerbeheer
// ============================================================================
function openModal(id) {
  document.getElementById(id).classList.remove('hidden');
}

function closeModal(id) {
  document.getElementById(id).classList.add('hidden');
}

document.querySelectorAll('.modal-close-btn').forEach((btn) => {
  btn.addEventListener('click', () => closeModal(btn.dataset.close));
});

document.querySelectorAll('.modal .modal-backdrop').forEach((backdrop) => {
  backdrop.addEventListener('click', () => backdrop.closest('.modal').classList.add('hidden'));
});

// US-01: Project aanmaken
const projCreateError = document.getElementById('proj-create-error');

document.getElementById('btn-new-project').addEventListener('click', () => {
  projCreateError.classList.add('hidden');
  document.getElementById('project-create-form').reset();
  document.getElementById('proj-create-radius').value = '2.5';
  openModal('project-create-modal');
});

document.getElementById('btn-use-map-center').addEventListener('click', () => {
  const c = map.getCenter();
  document.getElementById('proj-create-lat').value = c.lat.toFixed(6);
  document.getElementById('proj-create-lon').value = c.lng.toFixed(6);
});

document.getElementById('project-create-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  projCreateError.classList.add('hidden');
  try {
    const res = await fetch('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: document.getElementById('proj-create-name').value,
        plaats: document.getElementById('proj-create-place').value,
        lat: document.getElementById('proj-create-lat').value,
        lon: document.getElementById('proj-create-lon').value,
        radiusKm: document.getElementById('proj-create-radius').value
      })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      projCreateError.textContent = data.error || 'Project opslaan mislukt.';
      projCreateError.classList.remove('hidden');
      return;
    }
    closeModal('project-create-modal');
    await loadFromDatabase();
    map.setView([data.project.lat, data.project.lon], 12, { animate: true });
  } catch (err) {
    projCreateError.textContent = `Verbindingsfout: ${err.message}`;
    projCreateError.classList.remove('hidden');
  }
});

// US-02: Materiaal / GPS-tracker toevoegen
const trkCreateType = document.getElementById('trk-create-type');
const trkBordcodeField = document.getElementById('trk-bordcode-field');
const trkCreateProject = document.getElementById('trk-create-project');
const trkCreateError = document.getElementById('trk-create-error');

function syncBordcodeVisibility() {
  trkBordcodeField.style.display = trkCreateType.value === 'Verkeersbord' ? 'flex' : 'none';
}
trkCreateType.addEventListener('change', syncBordcodeVisibility);

document.getElementById('btn-new-tracker').addEventListener('click', () => {
  trkCreateError.classList.add('hidden');
  document.getElementById('tracker-create-form').reset();
  syncBordcodeVisibility();

  trkCreateProject.innerHTML = '<option value="">Niet toegewezen</option>';
  Object.entries(PROJECTS).forEach(([name, meta]) => {
    if (meta.status === 'Afgerond') return;
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = `${name} (${meta.projectNumber || ''})`;
    trkCreateProject.appendChild(opt);
  });

  openModal('tracker-create-modal');
});

document.getElementById('tracker-create-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  trkCreateError.classList.add('hidden');
  try {
    const res = await fetch('/api/trackers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: trkCreateType.value,
        materiaal: document.getElementById('trk-create-materiaal').value,
        notes: document.getElementById('trk-create-notes').value,
        bordcode: document.getElementById('trk-create-bordcode').value,
        id: document.getElementById('trk-create-id').value,
        devEui: document.getElementById('trk-create-deveui').value,
        project: trkCreateProject.value || null
      })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      trkCreateError.textContent = data.error || 'Registratie mislukt.';
      trkCreateError.classList.remove('hidden');
      return;
    }
    selectedId = data.tracker.id;
    closeModal('tracker-create-modal');
    await loadFromDatabase();
  } catch (err) {
    trkCreateError.textContent = `Verbindingsfout: ${err.message}`;
    trkCreateError.classList.remove('hidden');
  }
});

// Tracker bewerken vanuit details en projectbeheer.
let trackerEditOriginalId=null;
function openTrackerEditModal(id){
  const t=trackers.find(item=>item.id===id);
  if(!t || !t.registered || !currentUser || currentUser.role==='viewer')return;
  trackerEditOriginalId=t.id;
  const error=document.getElementById('trk-edit-error');
  error.classList.add('hidden');
  document.getElementById('trk-edit-id').value=t.id;
  document.getElementById('trk-edit-deveui').value=t.devEui||'';
  document.getElementById('trk-edit-materiaal').value=t.materiaal||'';
  const typeSelect=document.getElementById('trk-edit-type');
  typeSelect.innerHTML='';
  const types=new Set(['Verkeersbord','Afzethek','Verkeersbaken','Verkeerszuil',t.type]);
  types.forEach(type=>{const option=document.createElement('option');option.value=type;option.textContent=type;typeSelect.appendChild(option);});
  typeSelect.value=t.type;
  document.getElementById('trk-edit-bordcode').value=t.bordcode||'';
  document.getElementById('trk-edit-notes').value=t.notes||'';
  const select=document.getElementById('trk-edit-project');
  select.innerHTML='<option value="">Niet toegewezen</option>';
  Object.entries(PROJECTS).forEach(([name,meta])=>{
    if(meta.status==='Afgerond'&&name!==t.project)return;
    const option=document.createElement('option');
    option.value=name;option.textContent=name+(meta.projectNumber?' ('+meta.projectNumber+')':'');
    select.appendChild(option);
  });
  select.value=t.project||'';
  openModal('tracker-edit-modal');
}
async function submitTrackerEdit(event){
  event.preventDefault();
  const error=document.getElementById('trk-edit-error');
  const saveButton=document.getElementById('btn-save-tracker-edit');
  error.classList.add('hidden');
  if(!trackerEditOriginalId)return;
  saveButton.disabled=true;
  try {
    const body={
      id:document.getElementById('trk-edit-id').value,
      devEui:document.getElementById('trk-edit-deveui').value,
      materiaal:document.getElementById('trk-edit-materiaal').value,
      type:document.getElementById('trk-edit-type').value,
      bordcode:document.getElementById('trk-edit-bordcode').value,
      project:document.getElementById('trk-edit-project').value||null,
      notes:document.getElementById('trk-edit-notes').value
    };
    const response=await fetch('/api/trackers/'+encodeURIComponent(trackerEditOriginalId),{
      method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)
    });
    const data=await response.json();
    if(!response.ok||!data.ok)throw new Error(data.error||'Tracker opslaan mislukt.');
    selectedId=data.tracker.id;
    await loadFromDatabase();
    trackerEditOriginalId=null;
    closeModal('tracker-edit-modal');
  }catch(err){
    error.textContent='Opslaan mislukt: '+err.message;
    error.classList.remove('hidden');
  }finally{saveButton.disabled=false;}
}
window.rmOpenTrackerEdit=openTrackerEditModal;
document.getElementById('tracker-edit-form').addEventListener('submit',submitTrackerEdit);

// US-03: Project beheren & materialen verplaatsen
let managedProjectName = null;
const projManageError = document.getElementById('proj-manage-error');

function renderProjectManageContent() {
  const proj = PROJECTS[managedProjectName];
  if (!proj) return;

  document.getElementById('proj-manage-title').textContent = `Project beheren — ${managedProjectName}`;
  document.getElementById('proj-manage-meta').textContent = `${proj.projectNumber || ''} · Status: ${proj.status || 'Actief'}`;
  document.getElementById('proj-edit-name').value = managedProjectName;
  document.getElementById('proj-edit-place').value = proj.plaats || '';
  document.getElementById('proj-edit-lat').value = proj.lat;
  document.getElementById('proj-edit-lon').value = proj.lon;
  document.getElementById('proj-edit-radius').value = proj.radiusKm;

  const statusBtn = document.getElementById('btn-toggle-project-status');
  statusBtn.textContent = proj.status === 'Afgerond' ? 'Project heropenen' : 'Project afronden';

  const coupled = trackers.filter((t) => t.project === managedProjectName);
  document.getElementById('proj-coupled-count').textContent = coupled.length;
  const otherProjects = Object.keys(PROJECTS).filter(
    (name) => name !== managedProjectName && PROJECTS[name].status !== 'Afgerond'
  );

  const coupledList = document.getElementById('proj-coupled-list');
  if (coupled.length === 0) {
    coupledList.innerHTML = '<div class="coords">Nog geen materialen gekoppeld aan dit project.</div>';
  } else {
    coupledList.innerHTML = coupled
      .map((t) => {
        const meta = STATUS_META[t.status] || STATUS_META.ok;
        const moveOpts = otherProjects.map((p) => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join('');
        return `
          <div class="manage-row">
            <div>
              <strong>${escapeHtml(t.materiaal)}</strong> <span class="badge badge-${t.status}">${meta.label}</span>
              <div class="coords">ID: ${escapeHtml(t.id)} · DevEUI: ${escapeHtml(t.devEui || '-')}</div>
            </div>
            <div class="manage-row-actions">
              ${
                otherProjects.length > 0
                  ? `<select class="move-target-select" data-trk="${escapeHtml(t.id)}">${moveOpts}</select>
                     <button class="btn btn-secondary btn-sm btn-move-trk" data-trk="${escapeHtml(t.id)}" type="button">Verplaats</button>`
                  : ''
              }
              <button class="btn btn-ghost btn-sm btn-edit-trk" data-trk="${escapeHtml(t.id)}" type="button">Bewerken</button>
              <button class="btn btn-ghost btn-sm btn-uncouple-trk" data-trk="${escapeHtml(t.id)}" type="button">Ontkoppel</button>
            </div>
          </div>
        `;
      })
      .join('');

    coupledList.querySelectorAll('.btn-move-trk').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const trkId = btn.dataset.trk;
        const select = btn.closest('.manage-row')?.querySelector('.move-target-select');
        if (!select || !select.value) return;
        await assignMaterial(trkId, select.value, `Overgeplaatst van ${managedProjectName} naar ${select.value}`);
      });
    });

    coupledList.querySelectorAll('.btn-edit-trk').forEach((btn) => {
      btn.addEventListener('click', () => {
        closeModal('project-manage-modal');
        openTrackerEditModal(btn.dataset.trk);
      });
    });

    coupledList.querySelectorAll('.btn-uncouple-trk').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await assignMaterial(btn.dataset.trk, null, `Ontkoppeld van ${managedProjectName}`);
      });
    });
  }

  // Bestaande niet-toegewezen materialen
  const unassigned = trackers.filter((t) => !t.project);
  const unassignedSelect = document.getElementById('proj-add-unassigned-select');
  const addBtn = document.getElementById('btn-add-unassigned');
  if (unassigned.length === 0) {
    unassignedSelect.innerHTML = '<option value="">Geen niet-toegewezen materialen beschikbaar</option>';
    addBtn.disabled = true;
  } else {
    unassignedSelect.innerHTML = unassigned
      .map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.materiaal)} (${escapeHtml(t.devEui)})</option>`)
      .join('');
    addBtn.disabled = false;
  }
}

function openProjectManageModal(projectName) {
  managedProjectName = projectName;
  projManageError.classList.add('hidden');
  renderProjectManageContent();
  openModal('project-manage-modal');
}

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

async function assignMaterial(trackerId, targetProject, note) {
  projManageError.classList.add('hidden');
  try {
    const res = await fetch(`/api/trackers/${encodeURIComponent(trackerId)}/assign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: targetProject, note })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      projManageError.textContent = data.error || 'Koppeling bijwerken mislukt.';
      projManageError.classList.remove('hidden');
      return;
    }
    await loadFromDatabase();
    renderProjectManageContent();
  } catch (err) {
    projManageError.textContent = `Verbindingsfout: ${err.message}`;
    projManageError.classList.remove('hidden');
  }
}

document.getElementById('btn-add-unassigned').addEventListener('click', async () => {
  const trkId = document.getElementById('proj-add-unassigned-select').value;
  if (!trkId || !managedProjectName) return;
  await assignMaterial(trkId, managedProjectName, `Toegevoegd aan ${managedProjectName}`);
});

document.getElementById('project-edit-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  projManageError.classList.add('hidden');
  const proj = PROJECTS[managedProjectName];
  if (!proj) return;
  try {
    const res = await fetch(`/api/projects/${encodeURIComponent(proj.projectNumber)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: document.getElementById('proj-edit-name').value,
        plaats: document.getElementById('proj-edit-place').value,
        lat: document.getElementById('proj-edit-lat').value,
        lon: document.getElementById('proj-edit-lon').value,
        radiusKm: document.getElementById('proj-edit-radius').value,
        status: proj.status
      })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      projManageError.textContent = data.error || 'Project opslaan mislukt.';
      projManageError.classList.remove('hidden');
      return;
    }
    managedProjectName = data.project.project;
    await loadFromDatabase();
    renderProjectManageContent();
  } catch (err) {
    projManageError.textContent = `Verbindingsfout: ${err.message}`;
    projManageError.classList.remove('hidden');
  }
});

document.getElementById('btn-toggle-project-status').addEventListener('click', async () => {
  projManageError.classList.add('hidden');
  const proj = PROJECTS[managedProjectName];
  if (!proj) return;
  const nextStatus = proj.status === 'Afgerond' ? 'Actief' : 'Afgerond';
  try {
    const res = await fetch(`/api/projects/${encodeURIComponent(proj.projectNumber)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: nextStatus })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      projManageError.textContent = data.error || 'Status wijzigen mislukt.';
      projManageError.classList.remove('hidden');
      return;
    }
    await loadFromDatabase();
    renderProjectManageContent();
  } catch (err) {
    projManageError.textContent = `Verbindingsfout: ${err.message}`;
    projManageError.classList.remove('hidden');
  }
});

// ============================================================================
// Admin Dashboard: Telefoonnummers & SSO-gebruikers beheren
// ============================================================================
const adminUsersError = document.getElementById('admin-users-error');
const adminUsersInfo = document.getElementById('admin-users-info');
const adminUsersList = document.getElementById('admin-users-list');
const adminUsersCount = document.getElementById('admin-users-count');
const adminAuditList = document.getElementById('admin-audit-list');
const adminAuditCount = document.getElementById('admin-audit-count');
const adminTabUsers = document.getElementById('admin-tab-users');
const adminTabAudit = document.getElementById('admin-tab-audit');
const adminTabButtons = document.querySelectorAll('.admin-tab');

function switchAdminTab(tab) {
  clearAdminMessages();
  adminTabButtons.forEach((b) => b.classList.toggle('active', b.dataset.adminTab === tab));
  adminTabUsers.classList.toggle('hidden', tab !== 'users');
  adminTabAudit.classList.toggle('hidden', tab !== 'audit');
  if (tab === 'audit') loadAdminAuditLogs();
  else loadAdminUsers();
}

adminTabButtons.forEach((btn) => {
  btn.addEventListener('click', () => switchAdminTab(btn.dataset.adminTab));
});

document.getElementById('btn-refresh-audit').addEventListener('click', loadAdminAuditLogs);

const ROLE_LABELS = {
  admin: 'Admin',
  user: 'Medewerker',
  viewer: 'Alleen lezen'
};

async function loadAdminAuditLogs() {
  try {
    const res = await fetch('/api/admin/audit-logs');
    const data = await res.json();
    if (!res.ok || !data.ok) {
      showAdminError(data.error || 'Kon activiteitenlogboek niet laden.');
      return;
    }
    const logs = data.logs || [];
    adminAuditCount.textContent = logs.length;
    if (logs.length === 0) {
      adminAuditList.innerHTML = '<div class="coords">Nog geen activiteiten geregistreerd.</div>';
      return;
    }
    adminAuditList.innerHTML = logs
      .map(
        (l) => `
        <div class="manage-row">
          <div>
            <strong>${l.details}</strong>
            <div class="coords">${l.actorPhone}${l.actorName ? ` (${l.actorName})` : ''} · ${l.action}</div>
          </div>
          <span class="coords">${formatDateTime(l.timestamp)}</span>
        </div>
      `
      )
      .join('');
  } catch (err) {
    showAdminError(`Verbindingsfout: ${err.message}`);
  }
}

function clearAdminMessages() {
  adminUsersError.classList.add('hidden');
  adminUsersInfo.classList.add('hidden');
}

function showAdminError(msg) {
  adminUsersError.textContent = msg;
  adminUsersError.classList.remove('hidden');
  adminUsersInfo.classList.add('hidden');
}

function showAdminInfo(msg) {
  adminUsersInfo.textContent = msg;
  adminUsersInfo.classList.remove('hidden');
  adminUsersError.classList.add('hidden');
}

async function loadAdminUsers() {
  try {
    const res = await fetch('/api/admin/users');
    const data = await res.json();
    if (!res.ok || !data.ok) {
      showAdminError(data.error || 'Kon gebruikers niet laden.');
      return;
    }

    const users = data.users || [];
    adminUsersCount.textContent = users.length;
    adminUsersList.innerHTML = users
      .map((u) => {
        const isSelf = currentUser && u.phone === currentUser.phone;
        const pairBadge = u.isPaired
          ? '<span class="badge badge-ok">Authenticator gekoppeld</span>'
          : '<span class="badge badge-low_battery">1e login: QR-code</span>';
        const activeBadge = u.active
          ? ''
          : '<span class="badge badge-moved">Geblokkeerd</span>';
        return `
          <div class="manage-row" data-user-row="${u.phone}">
            <div>
              <strong>${u.phone}</strong> ${pairBadge} ${activeBadge}
              <div class="coords">Laatste login: ${u.lastLoginAt ? formatDateTime(u.lastLoginAt) : 'Nog niet ingelogd'}</div>
            </div>
            <div class="manage-row-actions">
              <input class="admin-edit-input edit-user-name" data-phone="${u.phone}" type="text" value="${(u.name || '').replace(/"/g, '&quot;')}" placeholder="Naam" />
              <select class="edit-user-role" data-phone="${u.phone}" ${isSelf ? 'disabled' : ''}>
                <option value="user" ${u.role === 'user' ? 'selected' : ''}>${ROLE_LABELS.user}</option>
                <option value="viewer" ${u.role === 'viewer' ? 'selected' : ''}>${ROLE_LABELS.viewer}</option>
                <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>${ROLE_LABELS.admin}</option>
              </select>
              <button class="btn btn-primary btn-sm btn-save-user" data-phone="${u.phone}" type="button">Opslaan</button>
              <button class="btn btn-secondary btn-sm btn-reset-qr" data-phone="${u.phone}" type="button">Reset QR</button>
              ${
                !isSelf
                  ? `<button class="btn btn-ghost btn-sm btn-toggle-active" data-phone="${u.phone}" data-active="${u.active ? '1' : '0'}" type="button">
                       ${u.active ? 'Blokkeer' : 'Activeer'}
                     </button>
                     <button class="btn btn-ghost btn-sm btn-delete-user" data-phone="${u.phone}" type="button" style="color:#dc2626;">
                       Verwijder
                     </button>`
                  : '<span class="coords">(Jouw account)</span>'
              }
            </div>
          </div>
        `;
      })
      .join('');

    adminUsersList.querySelectorAll('.btn-save-user').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const phone = btn.dataset.phone;
        const nameEl = adminUsersList.querySelector(`.edit-user-name[data-phone="${phone}"]`);
        const roleEl = adminUsersList.querySelector(`.edit-user-role[data-phone="${phone}"]`);
        const r = await fetch(`/api/admin/users/${encodeURIComponent(phone)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: nameEl.value, role: roleEl.value })
        });
        const d = await r.json();
        if (!r.ok || !d.ok) return showAdminError(d.error || 'Opslaan mislukt.');
        showAdminInfo(`Gegevens van ${phone} opgeslagen (${ROLE_LABELS[d.user.role] || d.user.role}).`);
        loadAdminUsers();
      });
    });

    adminUsersList.querySelectorAll('.btn-reset-qr').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const phone = btn.dataset.phone;
        const r = await fetch(`/api/admin/users/${encodeURIComponent(phone)}/reset-totp`, { method: 'POST' });
        const d = await r.json();
        if (!r.ok || !d.ok) return showAdminError(d.error || 'Reset mislukt.');
        showAdminInfo(`Authenticator voor ${phone} gereset. Deel deze activatiecode privé met de medewerker (24 uur geldig, éénmalig): ${d.activationCode || 'zie server'}`);
        loadAdminUsers();
      });
    });

    adminUsersList.querySelectorAll('.btn-toggle-active').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const phone = btn.dataset.phone;
        const nextActive = btn.dataset.active !== '1';
        const r = await fetch(`/api/admin/users/${encodeURIComponent(phone)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ active: nextActive })
        });
        const d = await r.json();
        if (!r.ok || !d.ok) return showAdminError(d.error || 'Status wijzigen mislukt.');
        showAdminInfo(`Telefoonnummer ${phone} is nu ${nextActive ? 'actief' : 'geblokkeerd'}.`);
        loadAdminUsers();
      });
    });

    adminUsersList.querySelectorAll('.btn-delete-user').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const phone = btn.dataset.phone;
        const r = await fetch(`/api/admin/users/${encodeURIComponent(phone)}`, { method: 'DELETE' });
        const d = await r.json();
        if (!r.ok || !d.ok) return showAdminError(d.error || 'Verwijderen mislukt.');
        showAdminInfo(`Telefoonnummer ${phone} verwijderd.`);
        loadAdminUsers();
      });
    });
  } catch (err) {
    showAdminError(`Verbindingsfout: ${err.message}`);
  }
}

btnAdminUsers.addEventListener('click', () => {
  clearAdminMessages();
  document.getElementById('admin-add-user-form').reset();
  openModal('admin-users-modal');
  switchAdminTab('users');
});

document.getElementById('admin-add-user-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  clearAdminMessages();
  try {
    const res = await fetch('/api/admin/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: document.getElementById('admin-phone').value,
        name: document.getElementById('admin-name').value,
        role: document.getElementById('admin-role').value
      })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      showAdminError(data.error || 'Toevoegen mislukt.');
      return;
    }
    document.getElementById('admin-add-user-form').reset();
    showAdminInfo(`Telefoonnummer ${data.user.phone} toegevoegd. Deel de activatiecode privé met de medewerker (24 uur geldig, éénmalig): ${data.activationCode || 'zie server'}`);
    loadAdminUsers();
  } catch (err) {
    showAdminError(`Verbindingsfout: ${err.message}`);
  }
});
