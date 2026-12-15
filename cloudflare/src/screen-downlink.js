// Small, server-side-only TTN display command. No tracker/health schema changes.
export async function queueScreen(env, deviceId, enabled, fetcher = fetch) {
  const app = env.TTN_APPLICATION_ID, key = env.TTN_DOWNLINK_API_KEY;
  if (!key) throw new Error('TTN_DOWNLINK_API_KEY ontbreekt');
  const valid = value => /^[a-z0-9](?:[a-z0-9-]{0,34}[a-z0-9])?$/.test(value || '');
  if (!valid(app) || !valid(deviceId)) throw new Error('TTN applicatie of device ID ongeldig');
  const base = new URL(env.TTN_API_BASE || 'https://eu1.cloud.thethings.network');
  if (base.protocol !== 'https:' || base.username || base.password ||
      base.pathname !== '/' || base.search || base.hash) throw new Error('Ongeldige TTN API-host');
  const url = new URL('/api/v3/as/applications/' + app + '/devices/' + deviceId + '/down/push', base);
  const response = await fetcher(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ downlinks: [{
      f_port: 3, frm_payload: enabled ? '0QE=' : '0QA=',
      priority: 'NORMAL', confirmed: false
    }] })
  });
  if (!response.ok) throw new Error('TTN API HTTP ' + response.status);
  return { queued: true, note: 'TTN-wachtrij, pas na volgende uplink; geen apparaatbevestiging.' };
}
