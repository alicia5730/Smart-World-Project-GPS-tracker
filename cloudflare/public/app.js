const $ = id => document.getElementById(id);
const state = { cursor: '', cursors: [''], page: 0, next: null, trackers: [], search: '', selected: null, map: null, markers: null, fitted: false };
const formatter = new Intl.DateTimeFormat('nl-NL', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Amsterdam' });
function formatDate(value) { if (!value) return '—'; const date = new Date(value); return Number.isNaN(date.getTime()) ? '—' : formatter.format(date); }
function field(parent, text, cls = '') { const el = document.createElement('span'); el.textContent = text; if (cls) el.className = cls; parent.append(el); return el; }
function td(row, text, cls = '') { const cell = document.createElement('td'); field(cell, text, cls); row.append(cell); return cell; }
function status(message, error = false) { $('status').textContent = message; $('status').classList.toggle('error', error); }
function hasPosition(t) { return Number.isFinite(t.latitude) && Number.isFinite(t.longitude) && Boolean(t.lastGpsAt); }
function linkFor(lat, lon) { return `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=15/${lat}/${lon}`; }
function initMap() {
  if (!window.L) { status('Kaartbibliotheek kon niet worden geladen. De tabel blijft beschikbaar.', true); return; }
  state.map = L.map('map', { scrollWheelZoom: false }).setView([52.15, 5.3], 7);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '&copy; OpenStreetMap-bijdragers', maxZoom: 18 }).addTo(state.map);
  state.markers = L.featureGroup().addTo(state.map);
}
function redrawMap(fit = false) {
  if (!state.markers) return;
  state.markers.clearLayers();
  for (const t of state.trackers.filter(hasPosition)) {
    const popup = document.createElement('div');
    field(popup, t.deviceId || t.devEui, 'mono');
    popup.append(document.createElement('br'));
    field(popup, `Laatste GPS: ${formatDate(t.lastGpsAt)}`);
    const marker = L.marker([t.latitude, t.longitude]).bindPopup(popup);
    marker.on('click', () => showDetails(t.devEui));
    marker.addTo(state.markers);
  }
  if ((fit || !state.fitted) && state.markers.getLayers().length) {
    state.map.fitBounds(state.markers.getBounds().pad(0.25), { maxZoom: 14 });
    state.fitted = true;
  }
}
function renderTable() {
  const tbody = $('trackerRows'); tbody.replaceChildren();
  for (const t of state.trackers) {
    const tr = document.createElement('tr');
    const id = td(tr, t.deviceId || t.devEui, 'mono');
    const small = document.createElement('div'); small.className = 'muted'; small.style.fontSize = '10px'; small.textContent = t.devEui; id.append(small);
    td(tr, formatDate(t.lastSeenAt));
    const eventCell = document.createElement('td'); field(eventCell, t.eventType || '—', `chip ${t.eventType === 'beweging' ? 'motion' : ''}`); tr.append(eventCell);
    td(tr, typeof t.batteryV === 'number' ? `${t.batteryV.toFixed(3)} V` : 'Onbekend');
    const pos = hasPosition(t) ? `${t.latitude.toFixed(5)}, ${t.longitude.toFixed(5)}` : 'Nog geen GPS-fix';
    td(tr, pos, hasPosition(t) ? 'mono' : 'muted');
    const action = document.createElement('td'); const btn = document.createElement('button'); btn.className = 'table-link'; btn.textContent = 'Details bekijken'; btn.addEventListener('click', () => showDetails(t.devEui)); action.append(btn); tr.append(action);
    tbody.append(tr);
  }
  if (!state.trackers.length) { const tr = document.createElement('tr'); const empty = document.createElement('td'); empty.colSpan = 6; empty.textContent = 'Geen trackers gevonden. Controleer of de Heltec een TTN-uplink verstuurt en de webhook gekoppeld is.'; tr.append(empty); tbody.append(tr); }
  $('trackerCount').textContent = String(state.trackers.length);
  $('gpsCount').textContent = String(state.trackers.filter(hasPosition).length);
  const oneDayAgo = Date.now() - 86400000;
  $('recentCount').textContent = String(state.trackers.filter(t => new Date(t.lastSeenAt).getTime() >= oneDayAgo).length);
  $('motionCount').textContent = String(state.trackers.filter(t => t.eventType === 'beweging').length);
  $('pageNumber').textContent = `Pagina ${state.page + 1}`;
  $('previous').disabled = state.page === 0;
  $('next').disabled = !state.next;
}
async function loadTrackers({ quiet = false } = {}) {
  try {
    const args = new URLSearchParams({ limit: '100', cursor: state.cursors[state.page] || '' });
    if (state.search) args.set('q', state.search);
    const response = await fetch(`/api/trackers?${args}`, { credentials: 'same-origin', cache: 'no-store' });
    if (response.status === 401) { location.assign('/login.html'); return; }
    if (!response.ok) throw new Error(`Server reageert met ${response.status}`);
    const data = await response.json();
    state.trackers = data.trackers || []; state.next = data.nextCursor;
    renderTable(); redrawMap();
    $('lastRefresh').textContent = `Laatst ververst: ${new Date().toLocaleTimeString('nl-NL')}`;
    if (!quiet) status('Live gegevens opgehaald. Geen actieve GPS-fix? Dan blijft de laatste geldige positie zichtbaar.');
    if (state.selected) await showDetails(state.selected, true);
  } catch (e) { status(`Fout bij ophalen: ${e.message}`, true); }
}
function detailRow(parent, name, value) { const row = document.createElement('div'); row.className = 'details-row'; field(row, name); const strong = document.createElement('strong'); strong.textContent = value; row.append(strong); parent.append(row); }
async function showDetails(devEui, quiet = false) {
  state.selected = devEui;
  const pane = $('details');
  if (!quiet) pane.textContent = 'Recente berichten ophalen...';
  try {
    const response = await fetch(`/api/trackers/${devEui}/events?limit=12`, { credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok) throw new Error(`Server reageert met ${response.status}`);
    const { events = [] } = await response.json();
    if (state.selected !== devEui) return;
    const t = state.trackers.find(x => x.devEui === devEui);
    const container = document.createElement('div'); container.className = 'details-data';
    field(container, t?.deviceId || devEui, 'details-id');
    detailRow(container, 'DevEUI', devEui);
    detailRow(container, 'Laatste TTN-contact', formatDate(t?.lastSeenAt));
    detailRow(container, 'Laatste GPS-fix', formatDate(t?.lastGpsAt));
    detailRow(container, 'Batterijspanning', typeof t?.batteryV === 'number' ? `${t.batteryV.toFixed(3)} V` : 'Onbekend');
    detailRow(container, 'Totaal opgeslagen', String(t?.totalEvents ?? '—'));
    if (t && hasPosition(t)) {
      const row = document.createElement('div'); row.className = 'details-row'; field(row, 'Locatie');
      const a = document.createElement('a'); a.href = linkFor(t.latitude, t.longitude); a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = 'Open in OpenStreetMap ↗'; row.append(a); container.append(row);
      if (!quiet && state.map) state.map.setView([t.latitude, t.longitude], 14);
    }
    const heading = document.createElement('div'); heading.className = 'history-header'; heading.textContent = 'Recente TTN-berichten'; container.append(heading);
    for (const event of events) {
      const row = document.createElement('div'); row.className = 'history-item'; field(row, event.eventType || '—');
      const time = document.createElement('time'); time.textContent = formatDate(event.receivedAt); row.append(time); container.append(row);
    }
    if (!events.length) field(container, 'Geen historie beschikbaar.', 'muted');
    pane.replaceChildren(container);
  } catch (e) { pane.textContent = `Kon de historie niet ophalen: ${e.message}`; }
}
$('fitMap').addEventListener('click', () => redrawMap(true));
$('next').addEventListener('click', () => { if (!state.next) return; state.page++; state.cursors[state.page] = state.next; state.fitted = false; loadTrackers(); });
$('previous').addEventListener('click', () => { if (!state.page) return; state.page--; state.fitted = false; loadTrackers(); });
let searchTimeout;
$('search').addEventListener('input', event => { clearTimeout(searchTimeout); searchTimeout = setTimeout(() => { state.search = event.target.value.trim(); state.cursors = ['']; state.page = 0; state.fitted = false; state.selected = null; $('details').textContent = 'Selecteer een tracker.'; loadTrackers(); }, 320); });
$('logout').addEventListener('click', async () => { try { await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' }); } finally { location.assign('/login.html'); } });
initMap(); loadTrackers();
setInterval(() => loadTrackers({ quiet: true }), 20000);
