/* RM export centre: ExcelJS workbook, current inventory + dated telemetry.
 * No invented costs, battery life, or historical project assignments. */
(function(){
'use strict';
const categories=[['maintenance','Onderhoud'],['deviations','Afwijkingen'],['materials','Materialen'],['trackers','Trackers'],['alerts','Systeemmeldingen'],['gps','GPS-historie']];
const palette={Overzicht:'173C59',Onderhoud:'C66A28',Afwijkingen:'B83C45',Materialen:'27805C',Trackers:'187D86',Systeemmeldingen:'7353A2','GPS-historie':'187D86','Projecttotalen':'173C59'};
const dt=v=>v?new Date(v).toLocaleString('nl-NL',{timeZone:'Europe/Amsterdam'}):'';
const health=t=>t.ttnHealth==='active'?'Actief':t.ttnHealth==='inactive'?'Inactief':'Onbekend';
const maintain=t=>t.ttnHealth!=='active'||t.batterijPct==null||t.batterijPct<=20||(Number.isFinite(t.batterijSpanning)&&t.batterijSpanning>=2.5&&t.batterijSpanning<=3.7);
const action=t=>[t.ttnHealth!=='active'?'Controleer verbinding en voeding':'',t.batterijPct==null?'Controleer batterijmeting':t.batterijPct<=20?'Controleer / laad batterij':''].filter(Boolean).join('; ')||'Controleer lage spanning';
const deviation=t=>Boolean(t.geofenceAlert);
const project=t=>t.project||'Niet toegewezen';
const dialog=document.createElement('dialog');
dialog.id='rm-export-dialog';
dialog.innerHTML='<form class="rm-export-form"><h2>Excel exporteren</h2><p>RM Verkeerstechniek · Rapportcentrum</p><fieldset><legend>Rapportonderdelen</legend>'+categories.map(([id,label])=>'<label><input type="checkbox" name="category" value="'+id+'" checked> '+label+'</label>').join('')+'</fieldset><fieldset><legend>Projecten en trackers (meerdere mogelijk)</legend><label>Projecten <select name="projects" multiple size="5"></select></label><small>Geen selectie = alle projecten</small><label>Trackers <select name="trackers" multiple size="5"></select></label><small>Geen selectie = alle trackers. Beide filters worden gecombineerd.</small></fieldset><fieldset><legend>Filters en periode</legend><label><input type="checkbox" name="deviationsOnly"> Alleen afwijkende materialen</label><label><input type="checkbox" name="maintenanceOnly"> Alleen onderhoud nodig</label><label>Periode <select name="period"><option value="7">7 dagen</option><option value="30" selected>30 dagen</option><option value="90">90 dagen</option><option value="all">Alle beschikbare historie</option><option value="custom">Zelf kiezen</option></select></label><div class="rm-export-dates" hidden><label>Vanaf <input type="date" name="from"></label><label>Tot en met <input type="date" name="to"></label></div><small>Periode geldt voor historische meldingen en GPS. Materiaal, onderhoud en afwijkingen zijn actuele momentopnamen; projectfilter gebruikt huidige koppeling.</small></fieldset><fieldset><legend>Opmaak</legend><label><input type="checkbox" name="summary" checked> Overzicht en projecttotalen</label></fieldset><p role="status" class="rm-export-status"></p><div class="rm-export-actions"><button type="button" class="btn btn-ghost" data-close>Annuleren</button><button type="submit" class="btn btn-excel">Download Excel (.xlsx)</button></div></form>';
document.body.append(dialog);
const form=dialog.querySelector('form'), el=n=>form.elements.namedItem(n), status=dialog.querySelector('[role=status]'), submit=form.querySelector('[type=submit]');
const selections=n=>Array.from(el(n).selectedOptions,o=>o.value);
function options(select,values){const old=new Set(Array.from(select.selectedOptions,o=>o.value));select.replaceChildren(...values.map(([value,label])=>{const o=new Option(label,value);o.selected=old.has(value);return o;}));}
function available(){const p=selections('projects');return trackers.filter(t=>!p.length||p.includes(project(t)));}
function updateTrackers(){options(el('trackers'),available().map(t=>[t.devEui,t.id+' — '+t.materiaal+' — '+project(t)]));}
el('projects').addEventListener('change',updateTrackers);
el('period').addEventListener('change',()=>{dialog.querySelector('.rm-export-dates').hidden=el('period').value!=='custom';});
dialog.querySelector('[data-close]').addEventListener('click',()=>dialog.close());
document.getElementById('btn-export').addEventListener('click',()=>{options(el('projects'),Array.from(new Set([...Object.keys(PROJECTS),...trackers.map(project)])).sort().map(p=>[p,p]));updateTrackers();status.textContent='';dialog.showModal();});
function period(){
 const now=new Date(), p=el('period').value;
 if(p==='custom'){
  if(!el('from').value||!el('to').value||el('from').value>el('to').value)throw Error('Kies een geldige begin- en einddatum.');
  const from=new Date(el('from').value+'T00:00:00'),to=new Date(el('to').value+'T00:00:00');to.setDate(to.getDate()+1);return {from:from.toISOString(),to:to.toISOString()};
 }
 return {from:p==='all'?'1970-01-01T00:00:00.000Z':new Date(now.getTime()-Number(p)*86400000).toISOString(),to:now.toISOString()};
}
async function eventsFor(rows,range){
 const all=[];const ids=rows.map(t=>t.devEui).filter(e=>/^[A-F0-9]{16}$/.test(e));
 for(let i=0;i<ids.length;i+=90){let cursor=0;do{
  const res=await fetch('/api/export/events',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({...range,euis:ids.slice(i,i+90),cursor})});
  if(!res.ok)throw Error('Historie ophalen mislukt (HTTP '+res.status+').');
  const data=await res.json();all.push(...data.events);cursor=data.nextCursor;
  if(all.length>100000)throw Error('Meer dan 100.000 historische regels. Kies een kortere periode of minder trackers.');
  status.textContent=all.length.toLocaleString('nl-NL')+' historische regels geladen…';
 }while(cursor!==null);}
 return all.sort((a,b)=>a.received_at.localeCompare(b.received_at));
}
function sheet(wb,name,headers,rows,meta){
 const ws=wb.addWorksheet(name,{properties:{tabColor:{argb:'FF'+palette[name]}},views:[{state:'frozen',ySplit:5}]});
 const count=headers.length;
 ws.mergeCells(1,1,1,count);ws.getCell('A1').value='RM VERKEERSTECHNIEK  |  '+name.toUpperCase();ws.getRow(1).height=31;
 ws.getCell('A1').font={name:'Calibri',size:17,bold:true,color:{argb:'FFFFFFFF'}};ws.getCell('A1').fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF'+palette[name]}};
 ws.mergeCells(2,1,2,count);ws.getCell('A2').value=meta;
 ws.mergeCells(3,1,3,count);ws.getCell('A3').value='Actuele status bij export • historie volgens gekozen periode • batterij indicatief';
 ws.getRow(2).height=23;ws.getRow(3).height=20;
 ws.getRow(5).values=headers;ws.getRow(5).height=29;
 ws.getRow(5).eachCell(c=>{c.font={bold:true,color:{argb:'FFFFFFFF'}};c.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF'+palette[name]}};c.alignment={vertical:'middle',wrapText:true};});
 rows.forEach((values,i)=>{const row=ws.addRow(values);row.eachCell({includeEmpty:true},c=>{c.font={name:'Calibri',size:11,color:{argb:'FF173C59'}};c.fill={type:'pattern',pattern:'solid',fgColor:{argb:i%2?'FFF0F5F8':'FFFFFFFF'}};c.alignment={vertical:'top',wrapText:true};if(typeof c.value==='string'&&/^(Kritiek|Inactief|Buiten projectzone|Hoog)/.test(c.value)){c.fill.fgColor.argb='FFFFDDE0';c.font.color.argb='FF9C2530';}else if(typeof c.value==='string'&&/^(Laag|Onbekend|Controleer|Onderhoud)/.test(c.value)){c.fill.fgColor.argb='FFFFE8C4';}else if(c.value==='Actief'){c.fill.fgColor.argb='FFDDF3E4';}});});
 ws.autoFilter={from:{row:5,column:1},to:{row:Math.max(5,5+rows.length),column:count}};
 headers.forEach((h,i)=>{ws.getColumn(i+1).width=Math.min(48,Math.max(15,h.length+4,...rows.slice(0,200).map(r=>String(r[i]??'').length+2)));});
 return ws;
}
form.addEventListener('submit',async e=>{
 e.preventDefault();submit.disabled=true;status.textContent='Rapport voorbereiden…';
 try{
 if(!window.ExcelJS)throw Error('Excel-module kon niet worden geladen.');
 const chosen=new Set(Array.from(form.querySelectorAll('[name=category]:checked'),x=>x.value));
 if(!chosen.size)throw Error('Selecteer minstens één rapportonderdeel.');
 const range=period(), ts=selections('trackers');
 if(typeof window.rmLiveRefresh==='function')await window.rmLiveRefresh();
 const rows=available().filter(t=>(!ts.length||ts.includes(t.devEui))&&(!el('maintenanceOnly').checked||maintain(t))&&(!el('deviationsOnly').checked||deviation(t)));
 const history=chosen.has('alerts')||chosen.has('gps')?await eventsFor(rows,range):[];
 const map=new Map(rows.map(t=>[t.devEui,t]));
 const wb=new ExcelJS.Workbook();wb.creator='RM Verkeerstechniek';wb.created=new Date();
 const meta='Export '+dt(new Date().toISOString())+' | Periode '+dt(range.from)+' – '+dt(range.to)+' | '+rows.length+' trackers';
 const base=t=>[project(t),t.materiaal,t.id,t.devEui];
 const cols=['Project','Materiaal','Tracker ID','DevEUI'];
 if(el('summary').checked){
 const groups=Array.from(new Set(rows.map(project))).sort();
 const totals=groups.map(p=>{const r=rows.filter(t=>project(t)===p);return [p,r.length,r.filter(t=>t.ttnHealth==='active').length,r.filter(maintain).length,r.filter(deviation).length,r.filter(t=>t.batterijPct==null).length];});
 const summary=sheet(wb,'Overzicht',['Kengetal','Waarde'],[['Trackers',rows.length],['Actief',rows.filter(t=>t.ttnHealth==='active').length],['Onderhoud nodig',rows.filter(maintain).length],['Buiten projectzone',rows.filter(deviation).length],['Batterij onbekend',rows.filter(t=>t.batterijPct==null).length],['Historische regels opgehaald',history.length]],meta);
 summary.getColumn(1).width=42;summary.getColumn(2).width=24;
 const pt=sheet(wb,'Projecttotalen',['Project','Trackers','Actief','Onderhoud','Afwijkingen','Batterij onbekend'],totals,meta);
 if(totals.length){const rr=6+totals.length;pt.getCell('A'+rr).value='TOTAAL';for(const c of ['B','C','D','E','F'])pt.getCell(c+rr).value={formula:'SUM('+c+'6:'+c+(rr-1)+')'};pt.getRow(rr).font={bold:true};}
 }
 if(chosen.has('maintenance'))sheet(wb,'Onderhoud',[...cols,'TTN-status','Batterij (%) geschat','Spanning (V)','Actie','Laatste contact'],rows.filter(maintain).map(t=>[...base(t),health(t),t.batterijPct,t.batterijSpanning,action(t),dt(t.lastTtnContact)]),meta);
 if(chosen.has('deviations'))sheet(wb,'Afwijkingen',[...cols,'Status','Afstand (km)','Buiten zone (m)','Laatste GPS'],rows.filter(deviation).map(t=>[...base(t),'Buiten projectzone',t.afstandKm,t.outsideZoneMeters,dt(t.laatsteGpsFix)]),meta);
 if(chosen.has('materials'))sheet(wb,'Materialen',[...cols,'Type','Locatie','Latitude','Longitude'],rows.map(t=>[...base(t),t.type,t.locatieNaam,t.lat,t.lon]),meta);
 if(chosen.has('trackers'))sheet(wb,'Trackers',[...cols,'TTN-status','Batterij (%) geschat','Spanning (V)','Batterijstatus','Laatste TTN-contact','Laatste GPS','Latitude','Longitude'],rows.map(t=>[...base(t),health(t),t.batterijPct,t.batterijSpanning,t.batterijStatus,dt(t.lastTtnContact),dt(t.laatsteGpsFix),t.lat,t.lon]),meta);
 if(chosen.has('alerts')){
 const alerts=rows.flatMap(t=>[...(maintain(t)?[[...base(t),'Actuele onderhoudsstatus',action(t),dt(t.lastTtnContact)]]:[]),...(deviation(t)?[[...base(t),'Buiten projectzone',t.melding,dt(t.laatsteGpsFix)]]:[])]);
 for(const x of history){const t=map.get(x.dev_eui);if(t)alerts.push([...base(t),'TTN '+x.event_type,x.gps_valid?'GPS geldig':'Geen GPS-fix',dt(x.received_at)]);}
 sheet(wb,'Systeemmeldingen',[...cols,'Type melding','Details','Tijdstip'],alerts,meta);
 }
 if(chosen.has('gps'))sheet(wb,'GPS-historie',[...cols,'GPS-tijd','Ontvangsttijd','Latitude','Longitude','Satellieten','Type'],history.filter(x=>x.gps_valid&&x.latitude!=null&&x.longitude!=null&&map.has(x.dev_eui)).map(x=>[...base(map.get(x.dev_eui)),dt(x.gps_time),dt(x.received_at),x.latitude,x.longitude,x.satellites,x.event_type]),meta);
 const bytes=await wb.xlsx.writeBuffer();const url=URL.createObjectURL(new Blob([bytes],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}));
 const a=document.createElement('a');a.href=url;a.download='RM_Rapport_'+new Date().toISOString().slice(0,10)+'.xlsx';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);status.textContent='Excel-rapport aangemaakt.';
 }catch(error){status.textContent=error.message;}finally{submit.disabled=false;}
});
})();
