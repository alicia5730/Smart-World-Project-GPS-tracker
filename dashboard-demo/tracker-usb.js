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
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const setStatus = msg => { status.textContent = msg; };
  function notify(msg) {
    message.textContent = msg;
    banner.classList.remove('hidden');
  }

  async function identify(port) {
    if (running) return false;
    running = true;
    scanButton.disabled = true;
    setStatus('USB-poort wordt gecontroleerd op RM Heltec-firmware...');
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
      setStatus('Geen RM Heltec-herkenningsantwoord. Controleer of de nieuwste RM_GPS_TTN.ino is geüpload.');
      return false;
    } catch (error) {
      setStatus('USB-detectie niet gelukt: ' + error.message +
        '. Sluit de Arduino Serial Monitor en controleer de browsertoestemming.');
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
      const port = await navigator.serial.requestPort();
      await identify(port);
    } catch (error) {
      if (error.name !== 'NotFoundError') {
        setStatus('Geen toegang tot USB: ' + error.message);
      }
    }
  });

  async function checkAuthorizedPorts() {
    if (!active || !('serial' in navigator) || !window.isSecureContext || running) return;
    try {
      const ports = await navigator.serial.getPorts();
      const p = ports.find(x => x !== lastReportedPort);
      if (p) await identify(p);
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
      if (active) identify(event.port).catch(() => {});
    });
    navigator.serial.addEventListener('disconnect', event => {
      if (event.port === lastReportedPort) {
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
