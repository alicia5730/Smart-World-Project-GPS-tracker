import test from 'node:test';
import assert from 'node:assert/strict';
import { trackerUpdate } from '../src/cloud-db.js';

function setup({ old = { id:'M-1',dev_eui:'70B3D57ED0000001',materiaal:'Bord',
  type:'Verkeersbord',bordcode:'J16',project:'Project Zeewolde',notes:'' },
  project = {project_number:'PRJ-0002',project:'Project Haarlem',status:'Actief'},
  duplicate = null } = {}) {
  const writes=[];
  const db={
    prepare(sql) { return { sql, bind(...values) {
      return {sql,values,async first() {
        if(sql.startsWith('SELECT * FROM trackers')) return old;
        if(sql.startsWith('SELECT id FROM trackers')) return duplicate;
        if(sql.startsWith('SELECT project_number')) return project;
        throw Error('Onverwachte query: '+sql);
      }};
    }}; },
    async batch(statements) { writes.push(...statements); }
  };
  return {db,writes};
}

test('D1 tracker update stores all metadata, moves projects and renames history keys',async()=>{
  const {db,writes}=setup();
  const updated=await trackerUpdate(db,'M-1',{
    id:'M-2',devEui:'70b3d57ed0000001',materiaal:'Baken noord',
    type:'Verkeersbaken',bordcode:'',project:'Project Haarlem',notes:'Berm kant 2'
  });
  assert.equal(updated.id,'M-2');
  assert.equal(updated.project,'Project Haarlem');
  assert.equal(updated.notes,'Berm kant 2');
  assert.equal(writes.length,5);
  assert.match(writes[0].sql,/UPDATE trackers SET id=/);
  assert.match(writes[1].sql,/UPDATE tracker_history SET tracker_id/);
  assert.match(writes[2].sql,/UPDATE project_assignments SET tracker_id/);
  assert.match(writes[3].sql,/unassigned_at/);
  assert.match(writes[4].sql,/INSERT INTO project_assignments/);
  assert.equal(writes[0].values[0],'M-2');
  assert.equal(writes[0].values[6],'Berm kant 2');
});
test('same project keeps history unmodified',async()=>{
  const {db,writes}=setup({project:{project:'Project Zeewolde',project_number:'PRJ-0001',status:'Actief'}});
  await trackerUpdate(db,'M-1',{notes:'Nieuwe uitleg',project:'Project Zeewolde'});
  assert.equal(writes.length,1);
});
test('duplicate ID, invalid EUI, closed project and unknown tracker rejected',async()=>{
  const duplicates=setup({duplicate:{id:'OTHER'}});
  await assert.rejects(trackerUpdate(duplicates.db,'M-1',{id:'OTHER'}),/al gekoppeld/);
  const a=setup();
  await assert.rejects(trackerUpdate(a.db,'M-1',{devEui:'fout'}),/geldig DevEUI/);
  const closed=setup({project:{project_number:'PRJ-2',project:'Project Haarlem',status:'Afgerond'}});
  await assert.rejects(trackerUpdate(closed.db,'M-1',{project:'Project Haarlem'}),/afgerond/);
  const missing=setup({old:null});
  await assert.rejects(trackerUpdate(missing.db,'M-1',{notes:'foo'}),/niet gevonden/);
});
