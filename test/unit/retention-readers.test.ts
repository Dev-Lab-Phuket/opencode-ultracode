import {test,expect} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store} from '../../src/storage/store';
import {ControlService} from '../../src/control/service';
import {viewSnapshot} from '../../src/control/snapshot';
import {runDigest,flushDigests} from '../../src/storage/digests';
import {recordSettlement,runRetentionMaintenance,retentionDay} from '../../src/storage/retention-store';
import {archivedRun} from '../../src/storage/archives';
for(const kind of ['snapshot','inspect','digest'] as const)test('archive defers while '+kind+' has old refs across await',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-archive-reader-')),s=await Store.open(root,join(root,'data'));s.acquire();const c=new ControlService(s,{} as never);
 try{
  const ref=await s.artifact('r',{ok:true,output:'read before archive'});s.transaction(()=>{s.reference('r',ref);s.db.query('INSERT INTO runs(id,identity,snapshot,state,calls) VALUES(?,?,?,?,1)').run('r','identity',JSON.stringify({source:'return 1;',origin:'origin',workspace:root,models:{},policy:{}}),'succeeded');s.db.query("INSERT INTO proposal_revisions VALUES('r',1,'r','identity')").run();s.db.query('INSERT INTO host_calls VALUES(?,0,?,?,?,?,?,?,?,?,?,?)').run('r','op','{"label":"unit","role":"reader"}','a','child','input','settled',ref.hash,ref.bytes,1,1);s.db.query('INSERT INTO completion_deliveries VALUES(?,?,?,?,?)').run('delivery','r','accepted',ref.hash,ref.bytes);recordSettlement(s,'r',1);});
  let entered!:()=>void,release!:()=>void;const started=new Promise<void>(r=>{entered=r;}),gate=new Promise<void>(r=>{release=r;});const original=s.readArtifact.bind(s);s.readArtifact=async ref=>{entered();await gate;return original(ref);};
  const ctx={session:{get:async()=>({title:'Origin',location:{directory:root}}),context:async()=>[]}} as never;
  const reading=kind==='snapshot'?viewSnapshot(ctx,c,'origin'):kind==='inspect'?c.inspect('r'):runDigest(s,'r');await started;
  expect(()=>runRetentionMaintenance(s,{protectNewest:1},()=>100*retentionDay,['r'])).toThrow('RETENTION_BUSY');expect(archivedRun(s,'r')).toBeNull();release();await reading;s.readArtifact=original;
  expect(runRetentionMaintenance(s,{protectNewest:1},()=>100*retentionDay,['r']).familiesArchived).toBe(1);s.readArtifact=async()=>{throw Error('stale refs resurrected');};
  if(kind==='snapshot')expect(JSON.stringify(await viewSnapshot(ctx,c,'origin'))).not.toContain('read before archive');else if(kind==='inspect')expect(await c.inspect('r')).toMatchObject({detailsUnavailable:'HISTORY_EXPIRED'});else expect((await runDigest(s,'r')).body).toContain('Replay unavailable');
 }finally{await flushDigests(s);s.release();s.close();await rm(root,{recursive:true,force:true});}
});
