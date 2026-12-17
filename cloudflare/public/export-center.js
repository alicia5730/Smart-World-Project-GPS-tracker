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
dialog.innerHTML='<form class="rm-export-form"><h2>Excel exporteren</h2><p>RM Verkeerstechniek · Rapportcentrum</p><fieldset><legend>Rapportonderdelen</legend>'+categories.map(([id,label])=>'<label><input type="checkbox" name="category" value="'+id+'" checked> '+label+'</label>').join('')+'</fieldset><fieldset><legend>Projecten en trackers (meerdere mogelijk)</legend><label>Projecten <select name="projects" multiple size="5"></select></label><small>Geen selectie = alle projecten</small><label>Trackers <select name="trackers" multiple size="5"></select></label><small>Geen selectie = alle trackers. Beide filters worden gecombineerd.</small></fieldset><fieldset><legend>Filters en periode</legend><label><input type="checkbox" name="deviationsOnly" checked> Alleen afwijkende materialen in tabblad Afwijkingen</label><label><input type="checkbox" name="maintenanceOnly" checked> Alleen onderhoudsgevallen in tabblad Onderhoud</label><label>Periode <select name="period"><option value="7">7 dagen</option><option value="30" selected>30 dagen</option><option value="90">90 dagen</option><option value="all">Alle beschikbare historie</option><option value="custom">Zelf kiezen</option></select></label><div class="rm-export-dates" hidden><label>Vanaf <input type="date" name="from"></label><label>Tot en met <input type="date" name="to"></label></div><small>De filters hierboven gelden uitsluitend voor hun eigen tabblad. Andere tabbladen behouden alle geselecteerde trackers. Periode geldt voor historische meldingen en GPS. Materiaal, onderhoud en afwijkingen zijn actuele momentopnamen; projectfilter gebruikt huidige koppeling.</small></fieldset><fieldset><legend>Opmaak</legend><label><input type="checkbox" name="summary" checked> Overzicht en projecttotalen</label><label><input type="checkbox" name="graphs" checked> Grafieken en visuele statistieken</label></fieldset><p role="status" class="rm-export-status"></p><div class="rm-export-actions"><button type="button" class="btn btn-ghost" data-close>Annuleren</button><button type="submit" class="btn btn-excel">Download Excel (.xlsx)</button></div></form>';
document.body.append(dialog);
const form=dialog.querySelector('form'), el=n=>form.elements.namedItem(n), status=dialog.querySelector('[role=status]'), submit=form.querySelector('[type=submit]');
const selections=n=>Array.from(el(n).selectedOptions,o=>o.value);
function options(select,values){const old=new Set(Array.from(select.selectedOptions,o=>o.value));select.replaceChildren(...values.map(([value,label])=>{const o=new Option(label,value);o.selected=old.has(value);return o;}));}
function available(source=trackers){const p=selections('projects');return source.filter(t=>!p.length||p.includes(project(t)));}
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
function sheet(wb,name,headers,rows,meta,emptyMessage='Geen gegevens voor deze selectie'){
 const ws=wb.addWorksheet(name,{properties:{tabColor:{argb:'FF'+palette[name]}},views:[{state:'frozen',ySplit:5}]});
 const count=headers.length;
 if(!rows.length){rows=[[emptyMessage]];}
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
// ExcelJS does not write native Excel charts. Embed sharp, offline PNG charts
// generated from the same filtered rows; the underlying figures remain numeric cells.
function addReportCharts(wb,rows,history,meta,includeHistory){
 const ws=wb.addWorksheet('Grafieken',{properties:{tabColor:{argb:'FF173C59'}}});
 for(let i=1;i<=16;i++)ws.getColumn(i).width=12;
 ws.mergeCells('A1:P1');ws.getCell('A1').value='RM VERKEERSTECHNIEK  |  GRAFIEKEN';
 ws.getCell('A1').font={bold:true,size:19,color:{argb:'FFFFFFFF'}};ws.getCell('A1').fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF173C59'}};ws.getRow(1).height=34;
 ws.mergeCells('A2:P2');ws.getCell('A2').value=meta;ws.getRow(2).height=24;
 ws.mergeCells('A3:P3');ws.getCell('A3').value='Grafieken zijn momentopnamen bij export; broncijfers staan onderaan. Batterijpercentages zijn indicatief.';
 const charts=[];
 const colors=['#27805C','#B83C45','#C66A28','#187D86','#7353A2','#64748B'];
 const count=fn=>rows.filter(fn).length;
 charts.push({title:'TTN-verbindingsstatus',labels:['Actief','Inactief','Onbekend'],values:['Actief','Inactief','Onbekend'].map(v=>count(t=>health(t)===v)),colors:[colors[0],colors[1],colors[5]],donut:true});
 charts.push({title:'Onderhoudsbehoefte',labels:['Onderhoud nodig','Geen onderhoudssignaal'],values:[count(maintain),rows.length-count(maintain)],colors:[colors[2],colors[0]],donut:true});
 charts.push({title:'Projectzone',labels:['Buiten zone','Binnen zone','Onbekend / niet gekoppeld'],values:[count(deviation),count(t=>!deviation(t)&&Number.isFinite(t.afstandKm)&&Boolean(t.project)),count(t=>!deviation(t)&&(!Number.isFinite(t.afstandKm)||!t.project))],colors:[colors[1],colors[0],colors[5]],donut:true});
 const bins=[['Kritiek (0–10%)',t=>Number.isFinite(t.batterijPct)&&t.batterijPct<=10],['Laag (11–20%)',t=>t.batterijPct>10&&t.batterijPct<=20],['Matig (21–50%)',t=>t.batterijPct>20&&t.batterijPct<=50],['Goed (>50%)',t=>t.batterijPct>50],['Onbekend',t=>!Number.isFinite(t.batterijPct)]];
 charts.push({title:'Batterijstatus (indicatief)',labels:bins.map(b=>b[0]),values:bins.map(b=>count(b[1])),colors:[colors[1],colors[2],'#D5A82B',colors[0],colors[5]]});
 const projects=new Map();for(const t of rows)projects.set(project(t),(projects.get(project(t))||0)+1);
 const ranked=[...projects].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0],'nl'));const top=ranked.slice(0,8);if(ranked.length>8)top.push(['Overige projecten',ranked.slice(8).reduce((a,b)=>a+b[1],0)]);
 charts.push({title:'Trackers per project (top 8 + overige)',labels:top.map(x=>x[0]),values:top.map(x=>x[1]),colors:[colors[3]]});
 if(includeHistory){const types=['beweging','periodiek','opstart'];charts.push({title:'TTN-meldingen in geselecteerde periode',labels:['Beweging','Periodiek','Opstart'],values:types.map(v=>history.filter(x=>x.event_type===v).length),colors:[colors[4],colors[3],colors[5]]});}
 const draw=chart=>{
  const canvas=document.createElement('canvas');canvas.width=900;canvas.height=460;const ctx=canvas.getContext('2d');
  ctx.fillStyle='#F0F5F8';ctx.fillRect(0,0,900,460);ctx.fillStyle='#FFFFFF';ctx.fillRect(12,12,876,436);
  ctx.fillStyle='#173C59';ctx.font='bold 27px Arial';ctx.fillText(chart.title,32,55,835);
  const total=chart.values.reduce((a,b)=>a+b,0);const color=i=>chart.colors[i%chart.colors.length];
  if(!total){ctx.font='24px Arial';ctx.fillStyle='#64748B';ctx.fillText('Geen gegevens voor deze selectie',32,130);return canvas.toDataURL('image/png');}
  if(chart.donut){
    let angle=-Math.PI/2;chart.values.forEach((v,i)=>{if(!v)return;const next=angle+v/total*Math.PI*2;ctx.beginPath();ctx.arc(218,245,115,angle,next);ctx.arc(218,245,74,next,angle,true);ctx.closePath();ctx.fillStyle=color(i);ctx.fill();angle=next;});
    ctx.fillStyle='#173C59';ctx.textAlign='center';ctx.font='bold 42px Arial';ctx.fillText(String(total),218,255);ctx.textAlign='left';
    chart.labels.forEach((label,i)=>{const y=144+i*63;ctx.fillStyle=color(i);ctx.fillRect(420,y-18,22,22);ctx.fillStyle='#173C59';ctx.font='22px Arial';ctx.fillText(label,454,y,380);ctx.font='bold 22px Arial';ctx.fillText(chart.values[i]+' ('+Math.round(chart.values[i]/total*100)+'%)',454,y+27);});
  }else{
    const max=Math.max(...chart.values,1),step=Math.min(58,350/Math.max(chart.labels.length,1));chart.labels.forEach((label,i)=>{const y=90+i*step;ctx.fillStyle='#173C59';ctx.font='20px Arial';ctx.fillText(label,32,y+21,290);ctx.fillStyle='#E8EFF4';ctx.fillRect(340,y,435,25);ctx.fillStyle=color(i);ctx.fillRect(340,y,435*chart.values[i]/max,25);ctx.fillStyle='#173C59';ctx.font='bold 20px Arial';ctx.fillText(String(chart.values[i]),790,y+21,75);});
  }return canvas.toDataURL('image/png');
 };
 charts.forEach((chart,i)=>{const image=wb.addImage({base64:draw(chart),extension:'png'});ws.addImage(image,{tl:{col:(i%2)*8,row:4+Math.floor(i/2)*15},ext:{width:670,height:342},editAs:'oneCell'});});
 let row=6+Math.ceil(charts.length/2)*15;ws.getCell('A'+row).value='BRONCIJFERS';ws.getRow(row).font={bold:true,color:{argb:'FF173C59'}};
 for(const chart of charts){row+=2;ws.getCell('A'+row).value=chart.title;ws.getRow(row).font={bold:true};chart.labels.forEach((label,i)=>{row++;ws.getCell('A'+row).value=label;ws.getCell('E'+row).value=chart.values[i];});}
}

form.addEventListener('submit',async e=>{
 e.preventDefault();submit.disabled=true;status.textContent='Rapport voorbereiden…';
 try{
 if(!window.ExcelJS)throw Error('Excel-module kon niet worden geladen.');
 const chosen=new Set(Array.from(form.querySelectorAll('[name=category]:checked'),x=>x.value));
 if(!chosen.size)throw Error('Selecteer minstens één rapportonderdeel.');
 const range=period(), ts=selections('trackers'), ps=selections('projects');
 const response=await fetch('/api/trackers',{credentials:'same-origin',cache:'no-store'});
 if(!response.ok)throw Error('Trackergegevens ophalen mislukt (HTTP '+response.status+'). Log zo nodig opnieuw in.');
 const snapshot=await response.json();
 if(!Array.isArray(snapshot.trackers)||!Array.isArray(snapshot.projects))throw Error('Ongeldige trackerrespons.');
 if(!snapshot.trackers.length)throw Error('De database geeft 0 trackers terug. Controleer eerst de live gegevens en TTN-ontvangst.');
 const projectMap=new Map(snapshot.projects.map(p=>[p.project,p]));
 const numeric=v=>v==null||v===''||!Number.isFinite(Number(v))?null:Number(v);
 const current=snapshot.trackers.map(raw=>{
  const t={...raw,devEui:String(raw.devEui||'').toUpperCase(),lat:numeric(raw.lat),lon:numeric(raw.lon),batterijPct:numeric(raw.batterijPct),batterijSpanning:numeric(raw.batterijSpanning)};
  const stamp=Date.parse(t.lastTtnContact),now=Date.now();
  t.ttnHealth=!Number.isFinite(stamp)||stamp>now+300000?'unknown':now-stamp>30*3600000?'inactive':'active';
  const p=projectMap.get(t.project);
  t.afstandKm=null;t.outsideZoneMeters=null;t.geofenceAlert=false;
  if(p&&t.lat!==null&&t.lon!==null&&Math.abs(t.lat)<=90&&Math.abs(t.lon)<=180&&!(t.lat===0&&t.lon===0)&&numeric(p.lat)!==null&&numeric(p.lon)!==null&&numeric(p.radiusKm)!==null){
   t.afstandKm=haversineKm(Number(p.lat),Number(p.lon),t.lat,t.lon);
   t.outsideZoneMeters=Math.round((t.afstandKm-Number(p.radiusKm))*1000);
   t.geofenceAlert=t.outsideZoneMeters>10;
  }
  t.melding=t.geofenceAlert?'Buiten projectzone: '+t.outsideZoneMeters+' m':t.locatieNaam||'';
  t.batterijStatus=t.batterijStatus||(t.batterijPct===null?'Onbekend':t.batterijPct<=10?'Kritiek':t.batterijPct<=20?'Laag':t.batterijPct<=50?'Matig':'Goed');
  return t;
 });
 const rows=current.filter(t=>(!ps.length||ps.includes(project(t)))&&(!ts.length||ts.includes(t.devEui)));
 if(!rows.length)throw Error('Geen trackers voldoen aan de selectie ('+current.length+' beschikbaar). Controleer de geselecteerde projecten en trackers.');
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
 if(chosen.has('maintenance'))sheet(wb,'Onderhoud',[...cols,'TTN-status','Batterij (%) geschat','Spanning (V)','Actie','Laatste contact'],rows.filter(t=>!el('maintenanceOnly').checked||maintain(t)).map(t=>[...base(t),health(t),t.batterijPct,t.batterijSpanning,maintain(t)?action(t):'Geen onderhoudssignaal',dt(t.lastTtnContact)]),meta,'Geen onderhoudssignalen vastgesteld');
 if(chosen.has('deviations'))sheet(wb,'Afwijkingen',[...cols,'Status','Afstand (km)','Buiten zone (m)','Laatste GPS'],rows.filter(t=>!el('deviationsOnly').checked||deviation(t)).map(t=>[...base(t),deviation(t)?'Buiten projectzone':Number.isFinite(t.afstandKm)&&t.project?'Binnen projectzone':'Onbekend / niet gekoppeld',t.afstandKm,Number.isFinite(t.outsideZoneMeters)?Math.max(0,t.outsideZoneMeters):null,dt(t.laatsteGpsFix)]),meta,'Geen afwijkingen vastgesteld');
 if(chosen.has('materials'))sheet(wb,'Materialen',[...cols,'Type','Locatie','Latitude','Longitude'],rows.map(t=>[...base(t),t.type,t.locatieNaam,t.lat,t.lon]),meta);
 if(chosen.has('trackers'))sheet(wb,'Trackers',[...cols,'TTN-status','Batterij (%) geschat','Spanning (V)','Batterijstatus','Laatste TTN-contact','Laatste GPS','Latitude','Longitude'],rows.map(t=>[...base(t),health(t),t.batterijPct,t.batterijSpanning,t.batterijStatus,dt(t.lastTtnContact),dt(t.laatsteGpsFix),t.lat,t.lon]),meta);
 if(chosen.has('alerts')){
 const alerts=rows.flatMap(t=>[...(maintain(t)?[[...base(t),'Actuele onderhoudsstatus',action(t),dt(t.lastTtnContact)]]:[]),...(deviation(t)?[[...base(t),'Buiten projectzone',t.melding,dt(t.laatsteGpsFix)]]:[])]);
 for(const x of history){const t=map.get(x.dev_eui);if(t)alerts.push([...base(t),'TTN '+x.event_type,x.gps_valid?'GPS geldig':'Geen GPS-fix',dt(x.received_at)]);}
 sheet(wb,'Systeemmeldingen',[...cols,'Type melding','Details','Tijdstip'],alerts,meta);
 }
 if(chosen.has('gps'))sheet(wb,'GPS-historie',[...cols,'GPS-tijd','Ontvangsttijd','Latitude','Longitude','Satellieten','Type'],history.filter(x=>x.gps_valid&&x.latitude!=null&&x.longitude!=null&&map.has(x.dev_eui)).map(x=>[...base(map.get(x.dev_eui)),dt(x.gps_time),dt(x.received_at),x.latitude,x.longitude,x.satellites,x.event_type]),meta);
 if(el('graphs').checked)addReportCharts(wb,rows,history,meta,chosen.has('alerts')||chosen.has('gps'));
 const bytes=await wb.xlsx.writeBuffer();const url=URL.createObjectURL(new Blob([bytes],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}));
 const a=document.createElement('a');a.href=url;a.download='RM_Rapport_'+new Date().toISOString().slice(0,10)+'.xlsx';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);status.textContent='Excel-rapport aangemaakt.';
 }catch(error){status.textContent=error.message;}finally{submit.disabled=false;}
});
})();
