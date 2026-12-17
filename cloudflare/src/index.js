// RM Verkeerstechniek original dashboard API on Cloudflare Workers + one D1 database.
// GET /index.html, app.js, styles.css, live-data.js, tracker-usb.js and assets
// are exact originals copied from dashboard-demo/ (only live-data.js is cloud-adapted).
import { parseTtnUplink } from './payload.js';
import { recordPositionChange } from './tracker-movement.js';
import { queueScreen } from './screen-downlink.js';
import { safeEqual, randomBase32, randomToken, sha256, verifyTotp, makeSession,
  readSession, sessionCookie, clearCookie, normalizePhone, isDutchPhone, provisioning } from './totp.js';
import * as store from './cloud-db.js';

const RESPONSE_HEADERS = {
  'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store',
  'X-Content-Type-Options':'nosniff', 'Referrer-Policy':'no-referrer'
};
const json=(data,status=200,extra={})=>new Response(JSON.stringify(data),{status,headers:{...RESPONSE_HEADERS,...extra}});
const problem=(error,status=400)=>json({ok:false,error},status);
// Laat alleen een naam/voorwaarde in Worker-logs zien, NOOIT secrets of hun waarden.
const coreProblems=env=>[
  ...(typeof env.DB?.prepare==='function'?[]:['DB D1-binding ontbreekt']),
  ...(typeof env.ASSETS?.fetch==='function'?[]:['ASSETS-binding ontbreekt']),
  ...(typeof env.SESSION_SECRET==='string' && env.SESSION_SECRET.length>=32
    ?[]:['SESSION_SECRET ontbreekt of is korter dan 32 tekens'])
];
const webhookProblems=env=>[
  ...(typeof env.TTN_WEBHOOK_PASSWORD==='string' && env.TTN_WEBHOOK_PASSWORD.length>=24
    ?[]:['TTN_WEBHOOK_PASSWORD ontbreekt of is korter dan 24 tekens']),
  ...(typeof env.TTN_APPLICATION_ID==='string' && env.TTN_APPLICATION_ID.trim() &&
       !env.TTN_APPLICATION_ID.startsWith('REPLACE_')
    ?[]:['TTN_APPLICATION_ID ontbreekt of is ongeldig'])
];
const bootstrapAvailable=env=>typeof env.BOOTSTRAP_TOKEN==='string' && env.BOOTSTRAP_TOKEN.length>=32;
const validOrigin=request=>!request.headers.has('Origin') || request.headers.get('Origin')===new URL(request.url).origin;
async function readJson(request,max=65536){
  const len=Number(request.headers.get('Content-Length') || 0);
  if(len>max)throw new Error('Verzoek is te groot.');
  if(!/application\/json/i.test(request.headers.get('Content-Type')||''))throw new Error('JSON vereist.');
  const text=await request.text();
  if(text.length>max)throw new Error('Verzoek is te groot.');
  const v=JSON.parse(text);
  if(!v || typeof v!=='object' || Array.isArray(v))throw new Error('JSON-object vereist.');
  return v;
}
async function currentUser(request,env){
  const phone=await readSession(request,env.SESSION_SECRET);
  if(!phone)return null;
  const user=await store.getUser(env.DB,phone);
  return user && user.active && user.is_paired ? user : null;
}
async function audit(env,user,action,details){await store.audit(env.DB,user,action,details);}
async function isBootstrapped(env){
  const r=await env.DB.prepare('SELECT 1 FROM users LIMIT 1').first();
  return Boolean(r);
}
async function bootstrapAuthorized(request,env){
  if(!bootstrapAvailable(env) || await isBootstrapped(env))return false;
  const provided=request.headers.get('Authorization')||'';
  return provided.startsWith('Bearer ') && await safeEqual(provided.slice(7),env.BOOTSTRAP_TOKEN);
}
async function bootstrapAdmin(request,env){
  if(!await bootstrapAuthorized(request,env))return problem('Initiële configuratie niet toegestaan.',403);
  const b=await readJson(request,4096);
  const phone=normalizePhone(b.phone),name=String(b.name||'Hoofdbeheerder').trim().slice(0,120);
  if(!isDutchPhone(phone))return problem('Ongeldig Nederlands telefoonnummer.');
  const secret=randomBase32(),activationCode=randomToken(32);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users(phone,name,role,totp_secret,is_paired,active,created_at) VALUES(?,?,'admin',?,0,1,?)")
      .bind(phone,name,secret,new Date().toISOString()),
    env.DB.prepare('INSERT INTO auth_enrollments(phone,token_hash,expires_at) VALUES(?,?,?)')
      .bind(phone,await sha256(activationCode),Math.floor(Date.now()/1000)+86400)
  ]);
  await audit(env,{phone,name},'CLOUD_BOOTSTRAP','Eerste admin via eenmalig bootstrap-token');
  return json({ok:true,phone,name,activationCode,...provisioning(secret,phone),message:'Sla QR en eenmalige activatiecode veilig op. Verwijder later BOOTSTRAP_TOKEN.'},201);
}

// Import existing SQLite project, materials and TOTP accounts through TLS with a one-time bootstrap token.
// IMPORTANT: upload users LAST. As soon as one is imported this endpoint is closed.
async function bootstrapImport(request,env){
  if(!await bootstrapAuthorized(request,env))return problem('Import niet toegestaan (bootstrap afgesloten).',403);
  const b=await readJson(request,1000000);
  const rows=Array.isArray(b.rows)?b.rows:[];
  if(rows.length>60)return problem('Maximaal 60 records per batch.',413);
  const stmt=[];
  const kind=String(b.kind||'');
  for(const v of rows){
    if(!v||typeof v!=='object'||Array.isArray(v))return problem('Ongeldig importrecord.');
    if(kind==='projects'){
      const p=String(v.project||'').trim(),n=String(v.project_number||'').trim();
      if(!p||!n||!Number.isFinite(Number(v.lat))||!Number.isFinite(Number(v.lon)))return problem('Ongeldig project.');
      stmt.push(env.DB.prepare(`INSERT INTO projects(project_number,project,plaats,lat,lon,radius_km,status,created_at)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(project_number) DO NOTHING`)
        .bind(n,p,String(v.plaats||p),Number(v.lat),Number(v.lon),Number(v.radius_km||3),v.status==='Afgerond'?'Afgerond':'Actief',v.created_at||new Date().toISOString()));
    }else if(kind==='trackers'){
      const eui=store.normalizeEui(v.dev_eui),id=String(v.id||'').trim();
      if(!id||!/^[A-F0-9]{16}$/.test(eui))return problem('Ongeldige tracker.');
      stmt.push(env.DB.prepare(`INSERT OR IGNORE INTO trackers(id,dev_eui,materiaal,type,bordcode,project,locatie_naam,lat,lon,laatst_bijgewerkt,last_gps_at,batterij_pct,batterij_spanning)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id,eui,String(v.materiaal||id),String(v.type||'Onbekend'),v.bordcode||null,v.project||null,
          v.locatie_naam||null,v.lat??null,v.lon??null,v.laatst_bijgewerkt||null,v.last_gps_at||null,v.batterij_pct??null,v.batterij_spanning??null));
    }else if(kind==='assignments'){
      if(!v.tracker_id||!v.assigned_at)return problem('Ongeldige toewijzing.');
      stmt.push(env.DB.prepare(`INSERT OR IGNORE INTO project_assignments(tracker_id,project_number,project_name,assigned_at,unassigned_at,note) VALUES(?,?,?,?,?,?)`)
        .bind(v.tracker_id,v.project_number||null,v.project_name||'',v.assigned_at,v.unassigned_at||null,v.note||null));
    }else if(kind==='history'){
      if(!v.tracker_id||!v.tijd||!Number.isFinite(Number(v.lat))||!Number.isFinite(Number(v.lon)))return problem('Ongeldige historie.');
      stmt.push(env.DB.prepare('INSERT OR IGNORE INTO tracker_history(tracker_id,tijd,plaats,lat,lon) VALUES(?,?,?,?,?)')
        .bind(v.tracker_id,v.tijd,v.plaats||'GPS via TTN',Number(v.lat),Number(v.lon)));
    }else if(kind==='events'){
      if(!/^[A-F0-9]{16}$/.test(store.normalizeEui(v.dev_eui))||!v.received_at||!v.dedup_key)return problem('Ongeldig TTN-event.');
      stmt.push(env.DB.prepare(`INSERT OR IGNORE INTO events(dedup_key,application_id,dev_eui,device_id,received_at,gps_time,gps_valid,latitude,longitude,event_type,motion,battery_v,satellites,payload_version,f_cnt,session)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(String(v.dedup_key),env.TTN_APPLICATION_ID,store.normalizeEui(v.dev_eui),v.device_id||'',v.received_at,v.gps_time||null,
          v.gps_valid?1:0,v.gps_valid?(v.latitude??null):null,v.gps_valid?(v.longitude??null):null,v.event_type||'periodiek',v.motion?1:0,
          v.battery_v??null,v.satellites??null,v.payload_version||'RM-GPS-v2',v.f_cnt||0,v.session||''));
    }else if(kind==='users'){
      const phone=normalizePhone(v.phone),role=['admin','user','viewer'].includes(v.role)?v.role:'user';
      if(!isDutchPhone(phone)||!/^[A-Z2-7]{16,128}$/.test(String(v.totp_secret||'')))return problem('Ongeldig gebruikersrecord.');
      stmt.push(env.DB.prepare('INSERT OR IGNORE INTO users(phone,name,role,totp_secret,is_paired,active,created_at,last_login_at) VALUES(?,?,?,?,?,?,?,?)')
        .bind(phone,String(v.name||'Medewerker'),role,v.totp_secret,v.is_paired?1:0,v.active?1:0,v.created_at||new Date().toISOString(),v.last_login_at||null));
    }else return problem('Onbekend importtype.',400);
  }
  if(kind==='users' && !rows.some(x=>x.role==='admin'&&x.active))return problem('Laatste gebruikersbatch moet minstens één actieve admin bevatten.');
  if(stmt.length)await env.DB.batch(stmt);
  return json({ok:true,kind,imported:stmt.length,bootstrapClosed:kind==='users'&&stmt.length>0});
}
async function inbound(request,env){
  const expected=`Basic ${btoa(`ttn-ingest:${env.TTN_WEBHOOK_PASSWORD}`)}`;
  if(!await safeEqual(request.headers.get('Authorization')||'',expected))return problem('TTN webhook heeft geen toegang.',401);
  const body=await readJson(request,16000);
  let r;
  try { r=await parseTtnUplink(body,env.TTN_APPLICATION_ID); }
  catch(e){ return problem(e.message,422); }
  const out=await env.DB.prepare(`INSERT OR IGNORE INTO events
    (dedup_key,application_id,dev_eui,device_id,received_at,gps_time,gps_valid,latitude,longitude,event_type,motion,battery_v,satellites,payload_version,f_cnt,session)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(r.dedup_key,r.application_id,r.dev_eui,r.device_id,r.received_at,r.gps_time,r.gps_valid,
      r.latitude,r.longitude,r.event_type,r.motion,r.battery_v,r.satellites,r.payload_version,r.f_cnt,r.session).run();
  // Also process a retried duplicate: an earlier attempt may have stored
  // the event but failed before persisting its movement alert.
  await recordPositionChange(env.DB,r);
  return json({ok:true,inserted:(out.meta?.changes||0)>0});
}
async function loginStart(request,env){
  const b=await readJson(request,3000);
  const user=await store.getUser(env.DB,b.phone);
  if(!user||!user.active)return problem('Telefoonnummer niet geautoriseerd.',403);
  if(user.is_paired)return json({ok:true,phone:user.phone,name:user.name,isPaired:true,qrDataUrl:null,manualSecret:null});
  const enrollment=await env.DB.prepare('SELECT token_hash,expires_at FROM auth_enrollments WHERE phone=?').bind(user.phone).first();
  if(!enrollment||!b.activationCode)return problem('Activatiecode van de beheerder vereist. Vraag de beheerder om een eenmalige code.',428);
  if(enrollment.expires_at<=Math.floor(Date.now()/1000)||!await safeEqual(await sha256(String(b.activationCode)),enrollment.token_hash))
    return problem('Activatiecode ongeldig of verlopen.',403);
  return json({ok:true,phone:user.phone,name:user.name,isPaired:false,...provisioning(user.totp_secret,user.phone)});
}
async function loginVerify(request,env){
  const b=await readJson(request,4096);
  const user=await store.getUser(env.DB,b.phone);
  if(!user||!user.active)return problem('Telefoonnummer niet geautoriseerd.',403);
  const rate=await store.loginAttempt(env.DB,request,env.SESSION_SECRET);
  if(rate.blocked)return problem('Te veel pogingen. Probeer over 15 minuten opnieuw.',429);
  if(!user.is_paired){
    const enrollment=await env.DB.prepare('SELECT token_hash,expires_at FROM auth_enrollments WHERE phone=?').bind(user.phone).first();
    if(!enrollment||!b.activationCode||enrollment.expires_at<=Math.floor(Date.now()/1000)||
       !await safeEqual(await sha256(String(b.activationCode)),enrollment.token_hash))return problem('Activatiecode vereist.',403);
  }
  if(!await verifyTotp(user.totp_secret,String(b.code||''))){
    await store.loginAttempt(env.DB,request,env.SESSION_SECRET,true);
    return problem('Ongeldige 6-cijferige Authenticator-code.',401);
  }
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET is_paired=1,last_login_at=? WHERE phone=?').bind(new Date().toISOString(),user.phone),
    env.DB.prepare('DELETE FROM auth_enrollments WHERE phone=?').bind(user.phone)
  ]);
  await audit(env,user,'LOGIN',`Ingelogd met Authenticator (${user.role})`);
  return json({ok:true,phone:user.phone,name:user.name,role:user.role},200,
    {'Set-Cookie':sessionCookie(request,await makeSession(env.SESSION_SECRET,user.phone))});
}
function secureAssets(response){
  const h=new Headers(response.headers);
  h.set('Cache-Control','no-store');h.set('X-Content-Type-Options','nosniff');h.set('Referrer-Policy','strict-origin-when-cross-origin');
  h.set('X-Frame-Options','DENY');
  h.set('Content-Security-Policy',[
    "default-src 'self'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'", "object-src 'none'",
    "script-src 'self' https://unpkg.com https://cdn.sheetjs.com",
    "style-src 'self' 'unsafe-inline' https://unpkg.com https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob: https://tile.openstreetmap.org https://unpkg.com",
    "connect-src 'self' https://api.pdok.nl https://nominatim.openstreetmap.org",
  ].join('; '));
  return new Response(response.body,{status:response.status,headers:h});
}
async function route(request,env){
  const url=new URL(request.url),path=url.pathname,method=request.method;
  if(path==='/api/health'&&method==='GET')return json({
    ok:coreProblems(env).length===0,service:'rm-gps-cloud',dashboard:'rm-original-v2',
    ttnConfigured:webhookProblems(env).length===0
  },coreProblems(env).length===0?200:503);
  const missing=coreProblems(env);
  if(missing.length){
    console.error('RM Worker setup onvolledig:',missing.join('; '));
    return problem('Cloudflare dashboard configuratie ontbreekt: zie Worker-logs voor de ontbrekende binding/secret.',503);
  }
  if(method!=='GET'&&method!=='HEAD'&&!validOrigin(request))return problem('Ongeldige request Origin.',403);
  if(path==='/api/ttn/uplink'){
    if(method!=='POST')return problem('POST vereist',405);
    const missingWebhook=webhookProblems(env);
    if(missingWebhook.length){
      console.error('RM TTN webhook configuratie onvolledig:',missingWebhook.join('; '));
      return problem('TTN webhook is niet geconfigureerd: zie Worker-logs.',503);
    }
    return inbound(request,env);
  }
  if(path==='/api/bootstrap/status'&&method==='GET')return json({setupRequired:!(await isBootstrapped(env)),bootstrapConfigured:bootstrapAvailable(env)});
  if(path==='/api/bootstrap/admin')return method==='POST'?bootstrapAdmin(request,env):problem('POST vereist',405);
  if(path==='/api/bootstrap/import')return method==='POST'?bootstrapImport(request,env):problem('POST vereist',405);
  if(path==='/api/auth/start')return method==='POST'?loginStart(request,env):problem('POST vereist',405);
  if(path==='/api/auth/verify')return method==='POST'?loginVerify(request,env):problem('POST vereist',405);
  if(path==='/api/auth/logout'&&method==='POST')return json({ok:true},200,{'Set-Cookie':clearCookie(request)});
  if(path==='/api/login')return problem('Wachtwoordlogin is vervangen door telefoonnummer + Authenticator.',410);
  const user=await currentUser(request,env);
  if(path==='/api/me')return user?json({authenticated:true,phone:user.phone,name:user.name,role:user.role}):json({authenticated:false},401);
  if(path.startsWith('/api/')){
    if(!user)return problem('Inloggen vereist.',401);
    const admin=user.role==='admin',writer=user.role!=='viewer';
    if(path==='/api/data'&&method==='GET')return json(await store.allData(env.DB));
    if(path==='/api/trackers'&&method==='GET')return json(await store.snapshot(env.DB));
    if(path==='/api/trackers/unregistered'&&method==='GET')return writer?json({ok:true,trackers:await store.unregistered(env.DB)}):problem('Alleen medewerkers en beheerders.',403);
    // TTN Class A: per device een 2-byte schermcommando in wachtrij zetten.
    const screen=path.match(/^\/api\/trackers\/([A-Fa-f0-9]{16})\/screen$/);
    if(screen && method==='POST'){
      if(!writer)return problem('Alleen medewerkers en beheerders.',403);
      const body=await readJson(request,512);
      if(typeof body.enabled!=='boolean')return problem('enabled moet true of false zijn.');
      const eui=screen[1].toUpperCase();
      const tracked=await env.DB.prepare('SELECT device_id FROM tracker_state WHERE dev_eui=?').bind(eui).first();
      if(!tracked?.device_id)return problem('TTN device ID onbekend: eerst een uplink ontvangen.',409);
      if(!env.TTN_DOWNLINK_API_KEY)return problem('TTN downlink API-key is nog niet ingesteld.',503);
      try {
        const result=await queueScreen(env,tracked.device_id,body.enabled);
        await audit(env,user,'SCREEN_REQUEST',eui+': '+(body.enabled?'30 seconden tonen':'uitschakelen'));
        return json({ok:true,...result},202);
      } catch(error) {
        console.error('TTN downlink geweigerd:',error?.message?.startsWith('TTN API HTTP')?error.message:'verbindingsfout');
        return problem('TTN accepteerde het schermverzoek niet. Controleer API-rechten en regio.',502);
      }
    }
    const gps=path.match(/^\/api\/trackers\/([A-Fa-f0-9]{16})\/events$/);
    if(gps&&method==='GET'){
      const r=await env.DB.prepare(`SELECT received_at AS receivedAt,gps_time AS gpsTime,gps_valid AS gpsValid,latitude,longitude,event_type AS eventType,
        motion,battery_v AS batteryV,satellites,payload_version AS payloadVersion,f_cnt AS frameCounter
        FROM events WHERE dev_eui=? ORDER BY received_at DESC,id DESC LIMIT 100`).bind(gps[1].toUpperCase()).all();
      return json({events:r.results||[],history:await store.history(env.DB,gps[1].toUpperCase(),100)});
    }
    if(path==='/api/admin/users'&&method==='GET')return admin?json({ok:true,users:await store.allUsers(env.DB)}):problem('Alleen beheerders.',403);
    if(path==='/api/admin/audit-logs'&&method==='GET')return admin?json({ok:true,logs:await store.auditList(env.DB)}):problem('Alleen beheerders.',403);
    if(path==='/api/admin/users'&&method==='POST'){
      if(!admin)return problem('Alleen beheerders.',403);
      const created=await store.createUser(env.DB,await readJson(request,4096));
      await audit(env,user,'USER_CREATED',`Gebruiker ${created.user.phone} aangemaakt`);
      return json({ok:true,...created},201);
    }
    if(path.startsWith('/api/admin/users/')){
      if(!admin)return problem('Alleen beheerders.',403);
      const reset=path.match(/^\/api\/admin\/users\/(.+)\/reset-totp$/);
      if(reset&&method==='POST'){
        const v=await store.resetUserOtp(env.DB,decodeURIComponent(reset[1]));
        await audit(env,user,'USER_QR_RESET',`Authenticator van ${v.phone} gereset`);
        return json({ok:true,...v});
      }
      const phone=normalizePhone(decodeURIComponent(path.slice('/api/admin/users/'.length)));
      if(!isDutchPhone(phone))return problem('Ongeldig telefoonnummer.');
      if(method==='PUT'){
        const b=await readJson(request,4096);
        if(phone===user.phone&&(b.active===false||(b.role&&b.role!=='admin')))
          return problem('Je kunt je eigen adminaccount niet blokkeren/degraderen.');
        const updated=await store.updateUser(env.DB,phone,b);
        await audit(env,user,'USER_UPDATED',`Gebruiker ${phone} bijgewerkt`);
        return json({ok:true,user:updated});
      }
      if(method==='DELETE'){
        if(phone===user.phone)return problem('Je kunt je eigen account niet verwijderen.');
        const deleted=await store.deleteUser(env.DB,phone);
        await audit(env,user,'USER_DELETED',`Gebruiker ${phone} verwijderd`);
        return json({ok:true,...deleted});
      }
    }
    if(path==='/api/projects'&&method==='POST'){
      if(!writer)return problem('Alleen medewerkers en beheerders.',403);
      const v=await store.projectCreate(env.DB,await readJson(request,4096));
      await audit(env,user,'PROJECT_CREATED',`Project ${v.project} aangemaakt`);
      return json({ok:true,project:v},201);
    }
    if(path.startsWith('/api/projects/')&&method==='PUT'){
      if(!writer)return problem('Alleen medewerkers en beheerders.',403);
      const v=await store.projectUpdate(env.DB,decodeURIComponent(path.slice('/api/projects/'.length)),await readJson(request,4096));
      await audit(env,user,'PROJECT_UPDATED',`Project ${v.project} gewijzigd`);
      return json({ok:true,project:v});
    }
    if(path==='/api/trackers'&&method==='POST'){
      if(!writer)return problem('Alleen medewerkers en beheerders.',403);
      const v=await store.trackerCreate(env.DB,await readJson(request,4096));
      await audit(env,user,'TRACKER_CREATED',`Materiaal ${v.id} geregistreerd`);
      return json({ok:true,tracker:v},201);
    }
    const trackerEdit=path.match(/^\/api\/trackers\/([^/]+)$/);
    if(trackerEdit&&method==='PUT'){
      if(!writer)return problem('Alleen medewerkers en beheerders.',403);
      const oldId=decodeURIComponent(trackerEdit[1]);
      const v=await store.trackerUpdate(env.DB,oldId,await readJson(request,8192));
      await audit(env,user,'TRACKER_UPDATED',`Materiaal ${oldId} gewijzigd naar ${v.id}, project: ${v.project||'geen project'}`);
      return json({ok:true,tracker:v});
    }
    const assignment=path.match(/^\/api\/trackers\/(.+)\/assign$/);
    if(assignment&&method==='POST'){
      if(!writer)return problem('Alleen medewerkers en beheerders.',403);
      const b=await readJson(request,4096);
      const v=await store.trackerAssign(env.DB,decodeURIComponent(assignment[1]),b.project||null,b.note||'Overgeplaatst');
      await audit(env,user,'TRACKER_ASSIGNED',`Materiaal ${v.trackerId} toegewezen aan ${v.project||'geen project'}`);
      return json({ok:true,...v});
    }
    if(path==='/api/import'&&method==='POST'){
      if(!writer)return problem('Alleen medewerkers en beheerders.',403);
      const v=await store.importWorkbook(env.DB,await readJson(request,5500000));
      await audit(env,user,'EXCEL_IMPORT',`Geïmporteerd: ${v.projectsCount} projecten, ${v.trackersCount} materialen`);
      return json({ok:true,...v});
    }
    if(path==='/api/lorawan/uplink')return problem('Gebruik de beveiligde TTN webhook /api/ttn/uplink.',410);
    return problem('API niet gevonden.',404);
  }
  if(method!=='GET'&&method!=='HEAD')return problem('Methode niet toegestaan.',405);
  if(path==='/login.html')return Response.redirect(new URL('/',request.url),302);
  if(path==='/data/trackers.xlsx')return problem('Gebruik de beveiligde live API; Excel-import/export is beschikbaar in het dashboard.',404);
  return secureAssets(await env.ASSETS.fetch(request));
}
export default {
  async fetch(request,env){
    try{return await route(request,env);}catch(e){
      if(e instanceof SyntaxError)return problem('Ongeldige JSON.',400);
      // Do not return or log raw TTN payloads, TOTP secrets, session tokens or SQL values.
      if(e instanceof Error && (/^Ongeldig|^Geen |^Project |^Materiaal|^Geofence|^Telefoon|^Import |^Onbekend |^Maximaal|^Verzoek |^JSON/.test(e.message)))
        return problem(e.message,400);
      console.error('RM cloud request failed:',e?.name||'Error');
      return problem('Interne serverfout; controleer Worker logs.',500);
    }
  }
};
