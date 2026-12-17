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
  openLink.addEventListener('click', () => {
    if (!active) return;
    const modal = document.getElementById('tracker-create-modal');
    // Do not reset the form if the user is already registering this device.
    if (!modal || modal.classList.contains('hidden')) openButton.click();
    if (modal) modal.classList.remove('hidden');
    if (formEui) formEui.focus();
  });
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
    let writer = null;
    let probing = null;
    let stopped = false;
    let sawSerialOutput = false;
    let sawOldFirmwareLog = false;
    let sawV2FirmwareLog = false;
    try {
      await port.open({ baudRate: 115200 });
      // ESP32-S3 (native USB) kan opnieuw opstarten bij COM-openen.
      // Begin eerst met LEZEN, blijf dan identificatiecommando's aanbieden
      // terwijl setup(), GNSS en LoRaWAN hun initialisatie doorlopen.
      await sleep(700);
      if (!port.writable || !port.readable) throw new Error('Geen bruikbare seriële verbinding');
      reader = port.readable.getReader();
      writer = port.writable.getWriter();
      const decoder = new TextDecoder();
      const encoder = new TextEncoder();
      const readUntilIdentified = (async () => {
        let recent = '';
        while (!stopped) {
          const { value, done } = await reader.read();
          if (done) return false;
          const chunk = decoder.decode(value, { stream: true });
          if (chunk) sawSerialOutput = true;
          recent = (recent + chunk).slice(-5000);
          if (/RM_HELTEC_READY\s+fw=v2/.test(recent)) return true;
          if (/RM-GPS v2 USB prototype|BEWEGING: direct TTN melden/.test(recent))
            sawV2FirmwareLog = true;
          if (/Start GPS \+ TTN OTAA|GPS gereed:|OTAA, poort 2/.test(recent))
            sawOldFirmwareLog = true;
        }
        return false;
      })();
      // Herhalen is nodig: een commando bij boot/reset kan verloren gaan.
      probing = (async () => {
        for (let attempt = 0; attempt < 12 && !stopped; attempt++) {
          await writer.write(encoder.encode('RM_IDENTIFY\n'));
          if (attempt === 2 && !quiet) {
            setStatus('Heltec wordt gecontroleerd: wacht op USB-opstart en herkenningsantwoord...');
          }
          await sleep(1000);
        }
      })().catch(error => {
        if (!stopped) console.warn('RM USB: schrijven naar COM-poort mislukt', error);
      });
      const identified = await Promise.race([
        readUntilIdentified,
        sleep(14000).then(() => false)
      ]);
      stopped = true;
      if (identified) {
        setStatus('Heltec met RM v2-firmware herkend! Voer zelf de DevEUI in en kies het materiaal en project.');
        notify('Nieuwe Heltec-tracker via USB herkend. Vul de DevEUI in om hem te registreren.');
        lastReportedPort = port;
        if (formEui) formEui.focus();
        return true;
      }
      if (!quiet) {
        if (sawOldFirmwareLog) {
          setStatus('USB is verbonden, maar de Heltec draait de oudere GPS-firmware. Upload RM_GPS_TTN_Display.ino uit main en probeer opnieuw.');
        } else if (sawV2FirmwareLog) {
          setStatus('RM v2-logs ontvangen, maar geen RM_IDENTIFY-antwoord. Controleer of de nieuwste firmware met USB-herkenning daadwerkelijk is geüpload.');
        } else if (sawSerialOutput) {
          setStatus('De COM-poort ontvangt gegevens, maar niet het RM-herkenningsantwoord. Controleer de juiste Heltec COM-poort en de geüploade firmware.');
        } else {
          setStatus('COM-poort geopend, maar helemaal geen seriële gegevens. Controleer Arduino Tools > USB CDC On Boot (indien beschikbaar), kies de Heltec-poort en herstart met RST.');
        }
      }
      return false;
    } catch (error) {
      const text = String(error && error.message || error);
      const busy = /failed to open|already open|access is denied|permission denied|in use|busy/i.test(text);
      const readable = busy
        ? 'Kan de COM-poort niet openen. Sluit Arduino Serial Monitor/Plotter, andere seriële tools en eventuele andere dashboardtabbladen. Trek USB los, sluit opnieuw aan en kies opnieuw USB-Heltec zoeken.'
        : 'USB-herkenning mislukt: ' + text + '. Controleer COM-poort, USB-kabel, Windows-driver en browsertoestemming.';
      if (!quiet) setStatus(readable);
      else if (!seenPortErrors.has(port)) {
        console.info('RM USB: automatische COM-controle overgeslagen: ' + readable);
        seenPortErrors.add(port);
      }
      return false;
    } finally {
      stopped = true;
      if (reader) {
        try { await reader.cancel(); } catch (_) {}
      }
      if (probing) {
        try { await probing; } catch (_) {}
      }
      if (reader) {
        try { reader.releaseLock(); } catch (_) {}
      }
      if (writer) {
        try { writer.releaseLock(); } catch (_) {}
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
        const use = document.createElement('button');
        use.type = 'button';
        use.className = 'btn btn-secondary btn-sm';
        use.textContent = 'Selecteer tracker';
        use.addEventListener('click', () => {
          if (!active || !formEui) return;
          const modal = document.getElementById('tracker-create-modal');
          if (!modal || modal.classList.contains('hidden')) openButton.click();
          if (modal) modal.classList.remove('hidden');
          formEui.value = t.devEui;
          formEui.focus();
        });
        line.append(code, description, use);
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
