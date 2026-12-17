// Authenticated export data. Filters historical events by current material assignment.
// Bounded paging: no silent truncation and no access to admin audit/security logs.
export async function exportEvents(db, body) {
  const euis=body.euis;
  if (!Array.isArray(euis)||!euis.length||euis.length>100||euis.some(e=>typeof e!=='string'||!/^[A-F0-9]{16}$/.test(e))) throw new Error('Selecteer 1–100 geldige DevEUIs per aanvraag.');
  const parseDate=v=>{if(typeof v!=='string'||!Number.isFinite(Date.parse(v)))throw new Error('Ongeldige rapportageperiode.');return new Date(v).toISOString();};
  const from=parseDate(body.from),to=parseDate(body.to);
  if(from>=to)throw new Error('Begindatum moet voor einddatum liggen.');
  const cursor=body.cursor??0;
  if(!Number.isSafeInteger(cursor)||cursor<0)throw new Error('Ongeldige cursor.');
  const placeholders=euis.map(()=>'?').join(',');
  const rows=await db.prepare(`SELECT id,dev_eui,received_at,gps_time,gps_valid,latitude,longitude,event_type,motion,battery_v,satellites
    FROM events WHERE dev_eui IN (${placeholders}) AND received_at>=? AND received_at<? AND id>? ORDER BY id LIMIT 1001`)
    .bind(...euis,from,to,cursor).all();
  const events=(rows.results||[]).slice(0,1000);
  return {events,nextCursor:(rows.results||[]).length>1000?events.at(-1).id:null};
}
