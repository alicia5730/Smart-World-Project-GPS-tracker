// D1 adaptation of dashboard-demo/db.js. All methods use prepared statements.
import { batteryStatus } from './battery-status.js';
// Local SQLite is not modified; TTN events, admin, materials and projects share ONE D1.
import { normalizePhone, isDutchPhone, randomBase32, randomToken, sha256 } from './totp.js';

const now = () => new Date().toISOString();
const fail = message => { throw new Error(message); };
const textValue = (x, max = 120) => String(x ?? '').trim().slice(0, max);
const coords = (value, limit, label) => {
  const n = Number(value);
  if (value === '' || value === null || value === undefined || !Number.isFinite(n) || Math.abs(n) > limit) fail(`Ongeldige ${label}.`);
  return n;
};
const radius = value => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > 10000) fail('Ongeldige geofence-radius.');
  return n;
};
export const normalizeEui = raw => String(raw || '').toUpperCase().replace(/[^A-F0-9]/g, '');
const validEui = raw => /^[A-F0-9]{16}$/.test(raw);
const mappedProject = p => ({ projectNumber:p.project_number, project:p.project, plaats:p.plaats,
  lat:p.lat, lon:p.lon, radiusKm:p.radius_km, status:p.status, createdAt:p.created_at });
const userPublic = row => row && ({ phone:row.phone, name:row.name, role:row.role,
  isPaired:Boolean(row.is_paired), active:Boolean(row.active), createdAt:row.created_at,
  lastLoginAt:row.last_login_at });

export async function getUser(db, rawPhone) {
  const phone=normalizePhone(rawPhone);
  if (!isDutchPhone(phone)) return null;
  return db.prepare('SELECT * FROM users WHERE phone=?').bind(phone).first();
}
export async function allUsers(db) {
  const r=await db.prepare('SELECT phone,name,role,is_paired,active,created_at,last_login_at FROM users ORDER BY role ASC,created_at ASC').all();
  return (r.results||[]).map(userPublic);
}
export async function audit(db, actor, action, details) {
  await db.prepare('INSERT INTO audit_logs(timestamp,actor_phone,actor_name,action,details) VALUES(?,?,?,?,?)')
    .bind(now(), actor?.phone || 'systeem', actor?.name || '', action, textValue(details, 2000)).run();
}
export async function auditList(db) {
  const r=await db.prepare('SELECT id,timestamp,actor_phone AS actorPhone,actor_name AS actorName,action,details FROM audit_logs ORDER BY id DESC LIMIT 100').all();
  return r.results || [];
}
export async function projectList(db) {
  const r=await db.prepare('SELECT * FROM projects ORDER BY project COLLATE NOCASE').all();
  return (r.results || []).map(mappedProject);
}
export async function snapshot(db, withAssignments = false) {
  const [projects,registered,live]=await Promise.all([
    projectList(db),
    db.prepare('SELECT id,dev_eui,materiaal,type,bordcode,project,notes,locatie_naam,lat,lon,laatst_bijgewerkt,last_gps_at,batterij_pct,batterij_spanning FROM trackers ORDER BY id LIMIT 5500').all(),
    db.prepare('SELECT dev_eui,device_id,last_seen_at,last_event_type,last_motion,last_battery_v,last_satellites,last_gps_at,latitude,longitude,total_events FROM tracker_state ORDER BY dev_eui LIMIT 5500').all()
  ]);
  const [movementRows, movementAlertsRows] = await Promise.all([
    db.prepare('SELECT dev_eui,last_alert_at,last_alert_distance_m FROM tracker_movement_state ORDER BY dev_eui LIMIT 5500').all(),
    db.prepare('SELECT id,dev_eui,received_at,gps_time,from_lat,from_lon,to_lat,to_lon,distance_m FROM tracker_movement_alerts WHERE received_at >= ? ORDER BY received_at DESC,id DESC LIMIT 25')
      .bind(new Date(Date.now() - 7 * 86400000).toISOString()).all()
  ]);
  const movementMap = new Map((movementRows.results||[]).map(r=>[r.dev_eui.toUpperCase(),r]));
  const regMap = new Map((registered.results||[]).map(r=>[r.dev_eui.toUpperCase(),r]));
  const statusMap = new Map((live.results||[]).map(r=>[r.dev_eui.toUpperCase(),r]));
  const allEui=new Set([...regMap.keys(),...statusMap.keys()]);
  const trackers=[];
  for(const devEui of allEui){
    const t=regMap.get(devEui), s=statusMap.get(devEui), m=movementMap.get(devEui);
    const lat=s?.latitude ?? t?.lat ?? null, lon=s?.longitude ?? t?.lon ?? null;
    const last = s?.last_seen_at && (!t?.laatst_bijgewerkt || s.last_seen_at >= t.laatst_bijgewerkt) ? s.last_seen_at : t?.laatst_bijgewerkt || null;
    const gpsAt=s?.last_gps_at ?? t?.last_gps_at ?? null;
    const event= s?.last_event_type || null;
    trackers.push({
      id:t?.id || `TTN-${devEui}`, devEui, deviceId:s?.device_id || null,
      materiaal:t?.materiaal || 'Niet gekoppeld', type:t?.type || 'Onbekend',
      bordcode:t?.bordcode || null, project:t?.project || '', notes:t?.notes || '', registered: Boolean(t),
      locatieNaam:event === 'beweging' ? 'Beweging gedetecteerd (TTN)' : (event ? 'GPS via TTN' : t?.locatie_naam || 'Nog geen TTN-melding'),
      lat,lon,laatstBijgewerkt:last,laatsteGpsFix:gpsAt,
      lastTtnContact:s?.last_seen_at || null,
      lastMovementAt:m?.last_alert_at || null,
      lastMovementMeters:m?.last_alert_distance_m ?? null,
      batterijPct:null, // voltages are uncalibrated; never fabricate a percentage
      batterijSpanning:s?.last_battery_v ?? t?.batterij_spanning ?? null,
       batterijStatus:batteryStatus(s?.last_battery_v ?? t?.batterij_spanning ?? null),
      history:[]
    });
  }
  trackers.sort((a,b)=>a.id.localeCompare(b.id,'nl'));
  if (withAssignments && trackers.length) {
    const r=await db.prepare('SELECT tracker_id,project_number AS projectNumber,project_name AS projectName,assigned_at AS assignedAt,unassigned_at AS unassignedAt,note FROM project_assignments ORDER BY assigned_at DESC LIMIT 20000').all();
    const map=new Map();
    for (const a of r.results||[]) { const arr=map.get(a.tracker_id) || []; if(arr.length<20) arr.push(a); map.set(a.tracker_id,arr); }
    for (const t of trackers) t.assignments=map.get(t.id) || [];
  }
  return {version:2,generatedAt:new Date().toISOString(),projects,trackers,
    movementAlerts:(movementAlertsRows.results||[]).map(a=>({
      id:a.id,devEui:a.dev_eui,receivedAt:a.received_at,gpsTime:a.gps_time,
      fromLat:a.from_lat,fromLon:a.from_lon,toLat:a.to_lat,toLon:a.to_lon,
      distanceM:a.distance_m
    }))};
}
export async function allData(db) {
  const s=await snapshot(db,true);
  return {projects:Object.fromEntries(s.projects.map(p=>[p.project,{projectNumber:p.projectNumber,plaats:p.plaats,lat:p.lat,lon:p.lon,radiusKm:p.radiusKm,status:p.status,createdAt:p.createdAt}])), trackers:s.trackers};
}
export async function unregistered(db) {
  const s=await snapshot(db);
  return s.trackers.filter(t=>!t.registered).map(t=>({devEui:t.devEui,laatstBijgewerkt:t.laatstBijgewerkt,locatieNaam:t.locatieNaam,gpsBeschikbaar:t.lat != null && t.lon != null}));
}
export async function history(db, eui, limit=100) {
  if (!validEui(eui)) fail('Ongeldige DevEUI');
  const t=await db.prepare('SELECT id FROM trackers WHERE dev_eui=?').bind(eui).first();
  const r=await db.prepare(`SELECT tijd,plaats,lat,lon FROM (
    SELECT COALESCE(gps_time,received_at) AS tijd,'GPS via TTN' AS plaats,latitude AS lat,longitude AS lon
      FROM events WHERE dev_eui=? AND gps_valid=1 AND latitude IS NOT NULL AND longitude IS NOT NULL
    UNION ALL
    SELECT tijd,plaats,lat,lon FROM tracker_history WHERE tracker_id=?
  ) ORDER BY tijd DESC LIMIT ?`).bind(eui,t?.id || '',Math.min(Math.max(1,Number(limit)||100),100)).all();
  return (r.results||[]).reverse();
}
export async function projectCreate(db, b) {
  const project=textValue(b.project),plaats=textValue(b.plaats);
  if(!project || !plaats) fail('Projectnaam en locatie zijn verplicht.');
  const lat=coords(b.lat,90,'latitude'),lon=coords(b.lon,180,'longitude'),rad=radius(b.radiusKm);
  if(await db.prepare('SELECT 1 FROM projects WHERE project=?').bind(project).first()) fail('Projectnaam bestaat al.');
  const rows=await db.prepare("SELECT MAX(CAST(SUBSTR(project_number,5) AS INTEGER)) AS max_num FROM projects WHERE project_number GLOB 'PRJ-*'").first();
  const num=`PRJ-${String((rows?.max_num || 0)+1).padStart(4,'0')}`;
  const timestamp=now();
  await db.prepare("INSERT INTO projects(project_number,project,plaats,lat,lon,radius_km,status,created_at) VALUES(?,?,?,?,?,?,'Actief',?)")
    .bind(num,project,plaats,lat,lon,rad,timestamp).run();
  return {projectNumber:num,project,plaats,lat,lon,radiusKm:rad,status:'Actief',createdAt:timestamp};
}
export async function projectUpdate(db,num,b){
  const old=await db.prepare('SELECT * FROM projects WHERE project_number=?').bind(num).first();
  if(!old) fail('Project niet gevonden.');
  const project=textValue(b.project ?? old.project),plaats=textValue(b.plaats ?? old.plaats);
  if(!project || !plaats) fail('Projectnaam en locatie zijn verplicht.');
  const lat=coords(b.lat ?? old.lat,90,'latitude'),lon=coords(b.lon ?? old.lon,180,'longitude'),rad=radius(b.radiusKm ?? old.radius_km);
  const status=b.status === 'Afgerond'?'Afgerond':'Actief';
  const conflict=await db.prepare('SELECT project_number FROM projects WHERE project=? AND project_number!=?').bind(project,num).first();
  if(conflict) fail('Projectnaam bestaat al.');
  const batch=[db.prepare('UPDATE projects SET project=?,plaats=?,lat=?,lon=?,radius_km=?,status=? WHERE project_number=?').bind(project,plaats,lat,lon,rad,status,num)];
  if (project!==old.project) {
    batch.push(db.prepare('UPDATE trackers SET project=? WHERE project=?').bind(project,old.project));
    batch.push(db.prepare('UPDATE project_assignments SET project_name=? WHERE project_number=?').bind(project,num));
  }
  if(status==='Afgerond' && old.status!=='Afgerond'){
    batch.push(db.prepare("UPDATE project_assignments SET unassigned_at=?,note=COALESCE(note,'') || ' (Project afgerond)' WHERE project_number=? AND unassigned_at IS NULL").bind(now(),num));
  }
  await db.batch(batch);
  return {projectNumber:num,project,plaats,lat,lon,radiusKm:rad,status};
}
export async function trackerCreate(db,b){
  const id=textValue(b.id,100),devEui=normalizeEui(b.devEui),type=textValue(b.type),bordcode=textValue(b.bordcode,40),project=textValue(b.project),notes=textValue(b.notes,2000);
  if(!id || !type || !validEui(devEui)) fail('Materiaal-ID, type en geldig DevEUI zijn verplicht.');
  if(await db.prepare('SELECT 1 FROM trackers WHERE id=? OR dev_eui=?').bind(id,devEui).first()) fail('Materiaal-ID of DevEUI is al gekoppeld.');
  let proj=null;
  if(project){proj=await db.prepare('SELECT project_number,project FROM projects WHERE project=?').bind(project).first();if(!proj)fail('Project bestaat niet.');}
  const materiaal=textValue(b.materiaal,200)||(type==='Verkeersbord'&&bordcode?`Bord ${bordcode} (${id})`:`${type} (${id})`);
  const batch=[db.prepare('INSERT INTO trackers(id,dev_eui,materiaal,type,bordcode,project,notes) VALUES(?,?,?,?,?,?,?)')
    .bind(id,devEui,materiaal,type,bordcode||null,proj?.project||null,notes)];
  if(proj)batch.push(db.prepare("INSERT INTO project_assignments(tracker_id,project_number,project_name,assigned_at,note) VALUES(?,?,?,?,'Geregistreerd en gekoppeld')")
    .bind(id,proj.project_number,proj.project,now()));
  await db.batch(batch);
  return {id,devEui,materiaal,type,bordcode,project:proj?.project||null,notes};
}
export async function trackerUpdate(db,currentId,b){
  if (!b || typeof b !== 'object' || Array.isArray(b)) fail('Ongeldige trackerwijziging.');
  const old=await db.prepare('SELECT * FROM trackers WHERE id=?').bind(currentId).first();
  if (!old) fail('Materiaal/tracker niet gevonden.');
  const id=textValue(b.id ?? old.id,100);
  const devEui=normalizeEui(b.devEui ?? old.dev_eui);
  const materiaal=textValue(b.materiaal ?? old.materiaal,200);
  const type=textValue(b.type ?? old.type,80);
  const bordcode=textValue(b.bordcode ?? old.bordcode,40);
  const notes=textValue(b.notes ?? old.notes,2000);
  const project=textValue(b.project === undefined ? old.project : b.project);
  if (!id || !materiaal || !type || !validEui(devEui)) fail('Materiaal-ID, naam, type en geldig DevEUI zijn verplicht.');
  const duplicate=await db.prepare('SELECT id FROM trackers WHERE (id=? OR dev_eui=?) AND id<>?')
    .bind(id,devEui,old.id).first();
  if (duplicate) fail('Materiaal-ID of DevEUI is al gekoppeld.');
  let proj=null;
  if (project) {
    proj=await db.prepare('SELECT project_number,project,status FROM projects WHERE project=?').bind(project).first();
    if (!proj) fail('Project bestaat niet.');
    if (proj.status === 'Afgerond' && proj.project !== old.project) fail('Project is afgerond.');
  }
  const changedProject=(proj?.project || '') !== (old.project || '');
  const changedId=id !== old.id;
  const batch=[
    db.prepare('UPDATE trackers SET id=?,dev_eui=?,materiaal=?,type=?,bordcode=?,project=?,notes=? WHERE id=?')
      .bind(id,devEui,materiaal,type,bordcode||null,proj?.project||null,notes,old.id)
  ];
  if (changedId) {
    batch.push(db.prepare('UPDATE tracker_history SET tracker_id=? WHERE tracker_id=?').bind(id,old.id));
    batch.push(db.prepare('UPDATE project_assignments SET tracker_id=? WHERE tracker_id=?').bind(id,old.id));
  }
  if (changedProject) {
    const time=now();
    batch.push(db.prepare('UPDATE project_assignments SET unassigned_at=? WHERE tracker_id=? AND unassigned_at IS NULL').bind(time,id));
    if (proj) batch.push(db.prepare('INSERT INTO project_assignments(tracker_id,project_number,project_name,assigned_at,note) VALUES(?,?,?,?,?)')
      .bind(id,proj.project_number,proj.project,time,'Project gewijzigd bij bewerken tracker'));
  }
  await db.batch(batch);
  return {id,devEui,materiaal,type,bordcode,project:proj?.project||null,notes};
}
export async function trackerAssign(db,id,project,note){
  const old=await db.prepare('SELECT id FROM trackers WHERE id=?').bind(id).first();if(!old)fail('Materiaal/tracker niet gevonden.');
  let proj=null;
  if(project){proj=await db.prepare('SELECT project_number,project FROM projects WHERE project=?').bind(project).first();if(!proj)fail('Doelproject niet gevonden.');}
  const time=now();
  const batch=[db.prepare('UPDATE project_assignments SET unassigned_at=? WHERE tracker_id=? AND unassigned_at IS NULL').bind(time,id),
    db.prepare('UPDATE trackers SET project=? WHERE id=?').bind(proj?.project||null,id)];
  if(proj)batch.push(db.prepare('INSERT INTO project_assignments(tracker_id,project_number,project_name,assigned_at,note) VALUES(?,?,?,?,?)')
    .bind(id,proj.project_number,proj.project,time,textValue(note||'Overgeplaatst',500)));
  await db.batch(batch);
  return {trackerId:id,project:proj?.project||null};
}
export async function importWorkbook(db,body){
  if(!body || typeof body !== 'object' || Array.isArray(body))fail('Ongeldige import');
  const projects=Object.entries(body.projects||{}),trackers=body.trackers||[];
  if(projects.length>2000 || !Array.isArray(trackers) || trackers.length>5000)fail('Import te groot');
  const pStatements=[];let idx=0;
  for(const [name,p] of projects){
    const n=textValue(name),loc=textValue(p?.plaats||name);
    const lat=coords(p?.lat,90,'latitude'),lon=coords(p?.lon,180,'longitude'),rad=radius(p?.radiusKm||3);
    const existing=await db.prepare('SELECT project_number FROM projects WHERE project=?').bind(n).first();
    const num=existing?.project_number||`IMP-${String(++idx).padStart(5,'0')}-${crypto.randomUUID().slice(0,6)}`;
    pStatements.push(db.prepare(`INSERT INTO projects(project_number,project,plaats,lat,lon,radius_km,status,created_at)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(project) DO UPDATE SET plaats=excluded.plaats,lat=excluded.lat,lon=excluded.lon,radius_km=excluded.radius_km`)
      .bind(num,n,loc,lat,lon,rad,p?.status==='Afgerond'?'Afgerond':'Actief',p?.createdAt||now()));
  }
  for(let i=0;i<pStatements.length;i+=75)await db.batch(pStatements.slice(i,i+75));
  let count=0;
  for(const t of trackers){
    const eui=normalizeEui(t.devEui); if(!validEui(eui)) continue;
    const id=textValue(t.id,100),materiaal=textValue(t.materiaal),type=textValue(t.type);
    if(!id || !type || !materiaal)continue;
    const lat=t.lat===null||t.lat===''?null:coords(t.lat,90,'latitude');
    const lon=t.lon===null||t.lon===''?null:coords(t.lon,180,'longitude');
    await db.prepare(`INSERT INTO trackers(id,dev_eui,materiaal,type,bordcode,project,locatie_naam,lat,lon,laatst_bijgewerkt,last_gps_at,batterij_pct,batterij_spanning)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET dev_eui=excluded.dev_eui,materiaal=excluded.materiaal,type=excluded.type,
       bordcode=excluded.bordcode,project=excluded.project`)
      .bind(id,eui,materiaal,type,textValue(t.bordcode)||null,textValue(t.project)||null,
        lat===null?null:textValue(t.locatieNaam),lat,lon,t.laatstBijgewerkt||null,lat===null?null:t.lastGpsAt||t.laatstBijgewerkt||null,
        t.batterijPct==null?null:Number(t.batterijPct),t.batterijSpanning==null?null:Number(t.batterijSpanning)).run();
    // Een oudere Excel-import mag later toegevoegde notities niet wissen.
    if(Object.prototype.hasOwnProperty.call(t,'notes'))
      await db.prepare('UPDATE trackers SET notes=? WHERE id=?').bind(textValue(t.notes,2000),id).run();
    if(Array.isArray(t.history)&&t.history.length){
      const stmts=[];
      for(const h of t.history.slice(-100)){
        if(h.tijd && Number.isFinite(Number(h.lat))&&Number.isFinite(Number(h.lon)))
          stmts.push(db.prepare('INSERT OR IGNORE INTO tracker_history(tracker_id,tijd,plaats,lat,lon) VALUES(?,?,?,?,?)')
            .bind(id,String(h.tijd),textValue(h.plaats||'Excel'),Number(h.lat),Number(h.lon)));
      }
      if(stmts.length)await db.batch(stmts);
    }
    count++;
  }
  return {projectsCount:projects.length,trackersCount:count};
}
export async function createUser(db,b){
  const phone=normalizePhone(b.phone);if(!isDutchPhone(phone))fail('Ongeldig Nederlands telefoonnummer.');
  if(await getUser(db,phone))fail('Telefoonnummer is al geregistreerd.');
  const name=textValue(b.name)||'Medewerker';
  const role=['admin','viewer'].includes(b.role)?b.role:'user';
  const secret=randomBase32();const code=randomToken(32),hash=await sha256(code),stamp=now();
  await db.batch([
    db.prepare('INSERT INTO users(phone,name,role,totp_secret,is_paired,active,created_at) VALUES(?,?,?,?,0,1,?)').bind(phone,name,role,secret,stamp),
    db.prepare('INSERT INTO auth_enrollments(phone,token_hash,expires_at) VALUES(?,?,?)').bind(phone,hash,Math.floor(Date.now()/1000)+86400)
  ]);
  return {user:{phone,name,role,isPaired:false,active:true,createdAt:stamp},activationCode:code};
}
export async function resetUserOtp(db,phone){
  const user=await getUser(db,phone);if(!user)fail('Gebruiker niet gevonden.');
  const secret=randomBase32(),code=randomToken(32),hash=await sha256(code);
  await db.batch([
    db.prepare('UPDATE users SET totp_secret=?,is_paired=0 WHERE phone=?').bind(secret,user.phone),
    db.prepare('INSERT INTO auth_enrollments(phone,token_hash,expires_at) VALUES(?,?,?) ON CONFLICT(phone) DO UPDATE SET token_hash=excluded.token_hash,expires_at=excluded.expires_at')
      .bind(user.phone,hash,Math.floor(Date.now()/1000)+86400)
  ]);
  return {phone:user.phone,isPaired:false,activationCode:code};
}
export async function updateUser(db,phone,b){
  const u=await getUser(db,phone);if(!u)fail('Gebruiker niet gevonden.');
  const name=b.name===undefined?u.name:textValue(b.name)||u.name;
  const role=b.role===undefined?u.role:['admin','user','viewer'].includes(b.role)?b.role:fail('Ongeldige rol');
  const active=b.active===undefined?u.active:(b.active?1:0);
  await db.prepare('UPDATE users SET name=?,role=?,active=? WHERE phone=?').bind(name,role,active,u.phone).run();
  return userPublic({...u,name,role,active});
}
export async function deleteUser(db,phone){
  const u=await getUser(db,phone);if(!u)fail('Gebruiker niet gevonden.');
  await db.batch([db.prepare('DELETE FROM auth_enrollments WHERE phone=?').bind(u.phone),db.prepare('DELETE FROM users WHERE phone=?').bind(u.phone)]);
  return {deleted:u.phone};
}
export async function loginAttempt(db,request,secret,isFailure=false){
  const ip=request.headers.get('CF-Connecting-IP') || 'localhost';
  const key=await sha256(`${ip}:${secret.slice(0,20)}`);
  const record=await db.prepare('SELECT * FROM otp_login_attempts WHERE client_hash=?').bind(key).first();
  const nowSec=Math.floor(Date.now()/1000),limit=300,lock=900;
  if(!isFailure){
    if(record?.blocked_until>nowSec)return {blocked:true};
    await db.prepare('DELETE FROM otp_login_attempts WHERE client_hash=?').bind(key).run();
    return {blocked:false};
  }
  const consecutive=record && nowSec-record.last_failed_at<lock?record.failed_count+1:1;
  const until=consecutive>=5?nowSec+lock:0;
  await db.prepare(`INSERT INTO otp_login_attempts(client_hash,failed_count,last_failed_at,blocked_until)
    VALUES(?,?,?,?) ON CONFLICT(client_hash) DO UPDATE SET failed_count=excluded.failed_count,last_failed_at=excluded.last_failed_at,blocked_until=excluded.blocked_until`)
    .bind(key,consecutive,nowSec,until).run();
  return {blocked:until>nowSec};
}
