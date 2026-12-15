'use strict';

// TTN API credentials blijven uitsluitend in server environment variables.
// Een gequeue'd Class A-downlink komt pas na de volgende uplink aan.
const URL_BASE = process.env.TTN_API_BASE || 'https://eu1.cloud.thethings.network';
function configured() {
  return Boolean(process.env.TTN_APP_ID && process.env.TTN_API_KEY);
}
async function requestScreen(deviceId, enabled) {
  if (!configured()) throw new Error('TTN_APP_ID en TTN_API_KEY ontbreken op de server.');
  if (!/^[a-z0-9](?:[a-z0-9-]{0,34}[a-z0-9])?$/.test(deviceId || ''))
    throw new Error('Geen geldig TTN device ID voor deze tracker.');
  const base = new URL(URL_BASE);
  if (base.protocol !== 'https:' || base.username || base.password ||
      base.pathname !== '/' || base.search || base.hash)
    throw new Error('TTN_API_BASE moet een vertrouwde HTTPS host zijn.');
  const app = process.env.TTN_APP_ID;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,34}[a-z0-9])?$/.test(app))
    throw new Error('Ongeldige TTN_APP_ID.');
  const endpoint = new URL('/api/v3/as/applications/' + app +
    '/devices/' + deviceId + '/down/push', base);
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + process.env.TTN_API_KEY,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ downlinks: [{
      f_port: 3, frm_payload: Buffer.from([0xD1, enabled ? 1 : 0]).toString('base64'),
      priority: 'NORMAL', confirmed: false
    }] }),
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error('TTN heeft de aanvraag niet geaccepteerd (HTTP ' + response.status + ').');
  return { queued: true, note: 'In wachtrij bij TTN; wordt pas na een volgende uplink ontvangen. Niet bevestigd door het apparaat.' };
}
module.exports = { configured, requestScreen };
