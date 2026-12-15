/* RM Verkeerstechniek - Heltec USB/Web Serial + TTN-ontdekking.
 * Een COM-poort is NIET automatisch een Heltec. Alleen de RM_IDENTIFY
 * handshake in onze firmware bewijst dat de juiste firmware draait.
 * Web Serial vereist HTTPS/localhost, Chrome/Edge en gebruikerstoestemming.
 * De DevEUI wordt altijd door de medewerker ingevoerd; geen OTAA-sleutels.
 */
(() => {
  'use strict';
  const scanButton = document.getElementById('btn-usb-identify');
  const status = document.getElementById('usb-tracker-status');
  const unknownButton = document.getElementById('btn-ttn-unregistered');
  const unknownList = document.getElementById('ttn-unregistered-list');
  const formEui = document.getElementById('trk-create-deveui');
  const openButton = document.getElementById('btn-new-tracker');
  if (!scanButton || !status || !openButton) return;

  const banner = document.createElement('div');
  banner.className = 'login-alert hidden';
  banner.setAttribute('role', 'status');
  banner.setAttribute('aria-live', 'polite');
  banner.style.marginTop = '8px';
  const message = document.createElement('span');
  const openLink = document.createElement('button');
  openLink.type = 'button';
  openLink.className = 'btn btn-secondary btn-sm';
  openLink.textContent = 'Tracker toevoegen';
  openLink.style.marginLeft = '10px';
  openLink.addEventListener('click', () => openButton.click());
  banner.append(message, openLink);
  openButton.parentElement.appendChild(banner);

  let running = false;
  let active = false;
  let lastUnknownDigest = null;
  let lastReportedPort = null;
  let chooserActive = false;
  const seenPortErrors = new WeakSet();
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const setStatus = msg => { status.textContent = msg; };
  function notify(msg) {
    message.textContent = msg;
    banner.classList.remove('hidden');
  }

  async function identify(port, quiet = false) {
    if (running || !port) return false;
    running = true;
    scanButton.disabled = true;
    if (!quiet) setStatus('USB-poort wordt gecontroleerd op RM Heltec-firmware...');
    let reader = null;
    let timer = null;
    try {
      await port.open({ baudRate: 115200 });
      // Openen kan de ESP32 resetten. Geef de firmware gelegenheid te starten.
      await sleep(1300);
      if (!port.writable || !port.readable) throw new Error('Geen bruikbare seriële verbinding');
      const writer = port.writable.getWriter();
      try {
        await writer.write(new TextEncoder().encode('RM_IDENTIFY\n'));
        await sleep(250);
        await writer.write(new TextEncoder().encode('RM_IDENTIFY\n'));
      } finally {
        writer.releaseLock();
      }
      reader = port.readable.getReader();
      timer = setTimeout(() => { reader.cancel().catch(() => {}); }, 5500);
      let text = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
        if (text.includes('RM_HELTEC_READY fw=v2')) {
          setStatus('Heltec Wireless Tracker met RM v2-firmware herkend! Vul nu handmatig de DevEUI in en kies het materiaal en project.');
          notify('Nieuwe Heltec-tracker via USB herkend. Vul de DevEUI in om hem te registreren.');
          lastReportedPort = port;
          formEui.focus();
          return true;
        }
        if (text.length > 8000) text = text.slice(-2000);
      }
      if (!quiet) setStatus('De COM-poort opent, maar het apparaat antwoordt niet op RM_IDENTIFY. Controleer of de nieuwe RM_GPS_TTN.ino op de Heltec staat.');
      return false;
    } catch (error) {
      const text = String(error && error.message || error);
      const busy = /failed to open|already open|access is denied|permission denied|in use|busy/i.test(text);
      const readable = busy
        ? 'Kan de COM-poort niet openen. Sluit Arduino Serial Monitor/Plotter, andere seriële tools en eventuele andere dashboardtabbladen. Trek USB los, sluit opnieuw aan en kies opnieuw USB-Heltec zoeken.'
        : 'USB-herkenning mislukt: ' + text + '. Controleer COM-poort, USB-kabel, Windows-driver en browsertoestemming.';
      // Automatische achtergrondcontrole van eerder toegestane COM-poorten:
      // laat een bezette poort geen valse "tracker kapot"-melding veroorzaken.
      if (!quiet) setStatus(readable);
      else if (!seenPortErrors.has(port)) {
        console.info('RM USB: automatische COM-controle overgeslagen: ' + readable);
        seenPortErrors.add(port);
      }
      return false;
    } finally {
      clearTimeout(timer);
      if (reader) {
        try { await reader.cancel(); } catch (_) {}
        try { reader.releaseLock(); } catch (_) {}
      }
      try { await port.close(); } catch (_) {}
      running = false;
      scanButton.disabled = false;
    }
  }

  scanButton.addEventListener('click', async () => {
    if (!('serial' in navigator) || !window.isSecureContext) {
      setStatus('USB-herkenning werkt in Chrome/Edge via HTTPS of http://localhost. Vul anders de DevEUI handmatig in.');
      return;
    }
    try {
      chooserActive = true;
      const port = await navigator.serial.requestPort();
      chooserActive = false;
      await identify(port, false);
    } catch (error) {
      if (error.name !== 'NotFoundError') {
        setStatus('Geen toegang tot USB: ' + error.message);
      }
    } finally {
      chooserActive = false;
    }
  });

  async function checkAuthorizedPorts() {
    if (!active || !('serial' in navigator) || !window.isSecureContext || running || chooserActive) return;
    try {
      const ports = await navigator.serial.getPorts();
      const p = ports.find(x => x !== lastReportedPort);
      if (p) await identify(p, true);
    } catch (_) {
      // De medewerker kan altijd zelf klikken op 'USB-Heltec zoeken'.
    }
  }

  async function showUnknown(silent = false) {
    if (!active) return;
    try {
      const response = await fetch('/api/trackers/unregistered', { cache: 'no-store' });
      if (!response.ok) return;
      const body = await response.json();
      const rows = Array.isArray(body.trackers) ? body.trackers : [];
      const signature = rows.map(x => x.devEui).sort().join('|');
      if (signature !== lastUnknownDigest && rows.length && silent) {
        notify(rows.length + ' via TTN ontdekte tracker(s) wachten op registratie. Kies Tracker toevoegen.');
      }
      lastUnknownDigest = signature;
      unknownList.replaceChildren();
      if (!rows.length) {
        unknownList.textContent = 'Geen ongekoppelde TTN-trackers gevonden.';
        return;
      }
      for (const t of rows.slice(0, 50)) {
        const line = document.createElement('div');
        line.style.margin = '6px 0';
        const code = document.createElement('code');
        code.textContent = t.devEui;
        const description = document.createElement('span');
        description.textContent = ' — TTN-contact: ' +
          (t.laatstBijgewerkt ? new Date(t.laatstBijgewerkt).toLocaleString('nl-NL') : 'onbekend');
        line.append(code, description);
        unknownList.appendChild(line);
      }
      if (rows.length > 50) {
        unknownList.appendChild(document.createTextNode('Nog ' + (rows.length - 50) + ' apparaten. Vul de DevEUI handmatig in.'));
      }
    } catch (_) {
      if (!silent) unknownList.textContent = 'TTN-apparaten tijdelijk niet beschikbaar.';
    }
  }

  unknownButton.addEventListener('click', () => showUnknown(false));

  if ('serial' in navigator && window.isSecureContext) {
    navigator.serial.addEventListener('connect', event => {
      // Modern Web Serial: het SerialPort-object staat in event.target.
      // Het oudere event.port-veld is niet overal aanwezig.
      const port = event.target;
      if (active && !chooserActive && port && typeof port.open === 'function')
        identify(port, true).catch(() => {});
    });
    navigator.serial.addEventListener('disconnect', event => {
      if (event.target === lastReportedPort) {
        lastReportedPort = null;
        setStatus('Heltec losgekoppeld. De opgeslagen projectkoppeling blijft bestaan.');
      }
    });
  }

  window.rmTrackerDiscoveryStart = function () {
    active = true;
    checkAuthorizedPorts();
    showUnknown(true);
  };
  window.rmTrackerDiscoveryStop = function () {
    active = false;
    banner.classList.add('hidden');
  };
  window.rmCheckUnregistered = function () { showUnknown(true); };
})();
