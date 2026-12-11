import {test,expect,beforeAll} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {Context} from '@opencode/plugin/promise/plugin';
import {Store} from '../../src/storage/store';
import {ControlService} from '../../src/control/service';
import {Controller} from '../../src/supervisor/controller';
import {viewSnapshot,configureSnapshotCache} from '../../src/control/snapshot';
import {loadWorkflows,collectWorkflowSources} from '../../src/storage/workflow-sources';
import {buildNative} from '../../scripts/test-native';
beforeAll(buildNative,60000);

const catalog=Array.from({length:6},(_,n)=>({name:'saved-'+n,source:'// '+'x'.repeat(40000)+'\nreturn await agent("child '+n+'");'}));
async function fixture(fn:(store:Store,service:ControlService,ctx:Context,root:string)=>Promise<void>){
 const root=await mkdtemp(join(tmpdir(),'uc-scale-')),store=await Store.open(root,join(root,'data'));store.acquire();
 const ctx={session:{get:async({sessionID}:{sessionID:string})=>({id:sessionID,title:'Lead'}),context:async()=>[]}} as unknown as Context;
 const service=new ControlService(store,{
  async propose(c,input){const id=await c.propose({source:String(input.source),args:null,workspace:root,origin:'origin',policy:{workflows:catalog},models:{},baseline:null});return {id,identity:store.get(id).identity,baseline:null};},
  async adapter(){return {async create(){return {result:Promise.resolve({ok:true as const,output:'done',usage:null}),async interrupt(){return 'confirmed' as const;}};},async reconcile(){return {status:'unknown' as const};}};},
  delivery(){return {async send(){},async inspect(){return 'accepted' as const;}};},async baseline(){return null;}});
 try{await fn(store,service,ctx,root);}finally{configureSnapshotCache({liveTtlMs:2000});await service.close();await rm(root,{recursive:true,force:true});}
}

test('saved-workflow catalogs are stored once by content, not copied into every run snapshot',()=>fixture(async(store,service)=>{
 for(let n=0;n<5;n++){await service.run({title:'Run '+n,source:'return await workflow("saved-1");'});await service.wait(service.runs()[0]!.physicalId);}
 const rows=store.db.query('SELECT id,length(snapshot) AS bytes,snapshot FROM runs').all() as {id:string;bytes:number;snapshot:string}[];
 expect(rows).toHaveLength(5);
 // Each snapshot keeps names and hashes only; the six 40 kB sources are stored once for the whole store.
 for(const row of rows){expect(row.bytes).toBeLessThan(20000);expect(JSON.parse(row.snapshot).policy.workflows).toBeUndefined();expect(JSON.parse(row.snapshot).policy.workflowRefs).toHaveLength(6);}
 expect((store.db.query('SELECT COUNT(*) AS n FROM workflow_sources').get() as {n:number}).n).toBe(6);
 // Nested workflows still resolve from the shared catalog, so every run executed the saved child.
 for(const row of rows)expect(store.get(row.id).state).toBe('succeeded');
 expect(loadWorkflows(store,JSON.parse(rows[0]!.snapshot).policy)?.map(w=>w.source)).toEqual(catalog.map(w=>w.source));
 // A referenced source is never collected; a tampered or missing source fails closed instead of running other code.
 expect(store.transaction(()=>collectWorkflowSources(store))).toBe(0);
 store.db.query("UPDATE workflow_sources SET source='return 1;' WHERE rowid=1").run();
 expect(()=>loadWorkflows(store,JSON.parse(rows[0]!.snapshot).policy)).toThrow('HISTORY_CORRUPT');
}),20000);

test('legacy inline catalogs in existing journals still load',()=>fixture(async(store)=>{
 const controller=new Controller(store,{async create(){throw Error('unused');},async reconcile(){return {status:'unknown'};}});
 const id=await controller.propose({source:'return 1;',args:null,workspace:store.project,origin:'origin',policy:{},models:{},baseline:null});
 const legacy={workflows:[{name:'old',source:'return "legacy";'}]};
 expect(loadWorkflows(store,legacy)).toEqual(legacy.workflows);expect(loadWorkflows(store,JSON.parse(store.get(id).snapshot).policy)).toBeUndefined();
}));

test('sidebar view returns only runs the sidebar shows and reuses settled run views',()=>fixture(async(store,service,ctx)=>{
 for(let n=0;n<4;n++){await service.run({title:'Old '+n,source:'return await agent("a");'});await service.wait(service.runs()[0]!.physicalId);}
 // Settled more than the sidebar's recent window ago: history, not sidebar content.
 store.db.query('UPDATE view_times SET updated_at=?').run(Date.now()-120000);
 const full=await viewSnapshot(ctx,service,'origin');expect(full.runs).toHaveLength(4);
 expect((await viewSnapshot(ctx,service,{sessionID:'origin',view:'sidebar'})).runs).toEqual([]);
 const latest=service.runs()[0]!.physicalId;store.db.query('UPDATE view_times SET updated_at=? WHERE run_id=?').run(Date.now(),latest);
 const sidebar=await viewSnapshot(ctx,service,{sessionID:'origin',view:'sidebar'});expect(sidebar.runs.map(r=>r.id)).toEqual([service.runs()[0]!.id]);
 await expect(viewSnapshot(ctx,service,{sessionID:'origin',view:'other' as never})).rejects.toThrow('SNAPSHOT_VIEW');
 // A settled run's view is reused until its journal moves: repeated polls do not rebuild it from the journal.
 let eventReads=0;const query=store.db.query.bind(store.db);
 (store.db as unknown as {query:typeof query}).query=((sql:string)=>{if(sql.startsWith('SELECT type,payload FROM run_events WHERE run_id=? ORDER BY seq'))eventReads++;return query(sql);}) as typeof query;
 try{
  const first=await viewSnapshot(ctx,service,'origin');expect(eventReads).toBe(0);expect(first.runs).toEqual(full.runs.map(r=>r.id===sidebar.runs[0]!.id?{...r,updatedAt:first.runs[0]!.updatedAt}:r));
  // Mutating a response never leaks into the cached view.
  (first.runs[0] as {title:string}).title='changed';expect((await viewSnapshot(ctx,service,'origin')).runs[0]!.title).not.toBe('changed');
  store.transaction(()=>store.event(latest,'LogRecorded',{message:'late'}));
  const after=await viewSnapshot(ctx,service,'origin');expect(eventReads).toBe(1);expect(after.runs[0]!.logs).toContain('late');
 }finally{(store.db as unknown as {query:typeof query}).query=query;}
}),20000);

test('sidebar view never builds superseded settled runs, so a cold cache does not read their transcripts',()=>fixture(async(store,service)=>{
 for(let n=0;n<6;n++){await service.run({title:'Run '+n,source:'return await agent("a");'});await service.wait(service.runs()[0]!.physicalId);}
 // Space the runs out: each settled before the next one started, and all settled outside the recent window.
 const ids=service.runs().map(r=>r.physicalId).reverse();const base=Date.now()-3600000;
 for(const [n,id] of ids.entries())store.db.query('UPDATE view_times SET created_at=?,updated_at=? WHERE run_id=?').run(base+n*60000,base+n*60000+1000,id);
 // A failed agent makes a superseded run "need attention", yet the sidebar still hides it once the session moved on.
 store.db.query("UPDATE runs SET state='failed' WHERE id=?").run(ids[0]);
 let reads=0;const counting={session:{get:async({sessionID}:{sessionID:string})=>({id:sessionID,title:'Lead'}),context:async()=>{reads++;return [];}}} as unknown as Context;
 configureSnapshotCache({liveTtlMs:2000});
 const sidebar=await viewSnapshot(counting,service,{sessionID:'origin',view:'sidebar'});
 expect(sidebar.runs).toEqual([]);
 // Only the latest run (not superseded) is built: one agent, one transcript read.
 expect(reads).toBe(1);
 // The full view still returns every run.
 expect((await viewSnapshot(counting,service,'origin')).runs).toHaveLength(6);
}),20000);

test('settled views whose child sessions are unreadable are still reused, but only briefly',()=>fixture(async(store,service,ctx)=>{
 await service.run({title:'Gone',source:'return await agent("a");'});await service.wait(service.runs()[0]!.physicalId);
 // Child sessions deleted from the host: views stay incomplete forever, so they must not be rebuilt on every poll.
 let reads=0;const missing={session:{get:async({sessionID}:{sessionID:string})=>{if(sessionID!=='origin')throw Error('gone');return {id:'origin',title:'Lead'};},context:async()=>{reads++;throw Error('gone');}}} as unknown as Context;
 await viewSnapshot(missing,service,'origin');const first=reads;expect(first).toBeGreaterThan(0);
 await viewSnapshot(missing,service,'origin');expect(reads).toBe(first);
 const now=Date.now;Date.now=()=>now()+120000;try{await viewSnapshot(missing,service,'origin');expect(reads).toBeGreaterThan(first);}finally{Date.now=now;}
 void ctx;
}),20000);

test('run headers never parse snapshots: status reads stay fast with very large snapshots',()=>fixture(async(store,service,ctx)=>{
 const controller=new Controller(store,{async create(){throw Error('unused');},async reconcile(){return {status:'unknown'};}});
 const big={notes:'y'.repeat(900000)};
 for(let n=0;n<40;n++){const id=await controller.propose({source:'return 1;',args:big,workspace:store.project,origin:'origin',policy:{},models:{},baseline:null});store.transaction(()=>{store.db.query("UPDATE runs SET state='succeeded' WHERE id=?").run(id);store.db.query('INSERT INTO proposal_revisions VALUES(?,?,?,?)').run(id,1,id,store.get(id).identity);store.db.query('INSERT INTO view_times VALUES(?,?,?,?)').run(id,Date.now(),Date.now()-120000,0);});}
 const parse=JSON.parse;let parsedBytes=0;JSON.parse=((text:string,...rest:unknown[])=>{parsedBytes+=text.length;return (parse as (t:string,...r:unknown[])=>unknown)(text,...rest);}) as typeof JSON.parse;
 try{
  const start=performance.now();
  expect((await viewSnapshot(ctx,service,{sessionID:'origin',view:'sidebar'})).runs).toEqual([]);
  for(const run of service.runs()){expect(store.head(run.physicalId).origin).toBe('origin');service.status(run.id);}
  // 40 snapshots of about 900 kB each: none of them is parsed to list, filter or report status.
  expect(parsedBytes).toBeLessThan(1000000);expect(performance.now()-start).toBeLessThan(5000);
 }finally{JSON.parse=parse;}
 // Header reads are answered from the covering index, never from the snapshot's overflow pages.
 const plan=(sql:string)=>JSON.stringify(store.db.query('EXPLAIN QUERY PLAN '+sql).all('x'));
 expect(plan("SELECT id,state,seq,json_extract(snapshot,'$.origin') FROM "+store.runHeads+' WHERE id=?')).toContain('COVERING INDEX runs_head');
}),30000);

test('reconnect regenerates only missing digest files',()=>fixture(async(store,service)=>{
 const {flushDigests}=await import('../../src/storage/digests');const {readdir,unlink,stat}=await import('node:fs/promises');
 for(let n=0;n<3;n++){await service.run({title:'Digest '+n,source:'return 1;'});await service.wait(service.runs()[0]!.physicalId);}
 await flushDigests(store);const directory=join(store.root,'digests');const files=(await readdir(directory)).filter(f=>f.endsWith('.md')).sort();expect(files).toHaveLength(3);
 const kept=join(directory,files[0]!),before=(await stat(kept)).mtimeMs;await unlink(join(directory,files[1]!));await Bun.sleep(20);
 service.regenerateDigests();await flushDigests(store);
 expect((await readdir(directory)).filter(f=>f.endsWith('.md')).sort()).toEqual(files);expect((await stat(kept)).mtimeMs).toBe(before);
}),20000);
