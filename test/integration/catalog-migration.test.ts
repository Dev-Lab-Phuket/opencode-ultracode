import {test,expect,beforeAll} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store,hash} from '../../src/storage/store';
import {Controller} from '../../src/supervisor/controller';
import {canonical} from '../../src/contracts/json';
import {runIdentity,loadWorkflows} from '../../src/storage/workflow-sources';
import {buildNative} from '../../scripts/test-native';
beforeAll(buildNative,60000);

const catalog=Array.from({length:4},(_,n)=>({name:'saved-'+n,source:'// '+'z'.repeat(60000)+'\nreturn '+n+';'}));
const unused={async create():Promise<never>{throw Error('unused');},async reconcile(){return {status:'unknown' as const};}};
async function fixture(fn:(store:Store,controller:Controller)=>Promise<void>){
 const root=await mkdtemp(join(tmpdir(),'uc-catalog-')),store=await Store.open(root,join(root,'data'));store.acquire();
 try{await fn(store,new Controller(store,unused));}finally{store.release();store.close();await rm(root,{recursive:true,force:true});}
}
/** A run as written by preview.64 and earlier: inline catalog, identity is the plain snapshot hash. */
async function legacyRun(store:Store,controller:Controller,state:string,workflows:unknown=catalog){
 const id=await controller.propose({source:'return 1;',args:null,workspace:store.project,origin:'origin',policy:{title:'t'},models:{},baseline:null});
 const snapshot=JSON.parse(store.get(id).snapshot);snapshot.policy.workflows=workflows;const identity=hash(snapshot);
 store.transaction(()=>{store.db.query('UPDATE runs SET snapshot=?,identity=?,state=? WHERE id=?').run(canonical(snapshot),identity,state,id);store.db.query('INSERT INTO workflow_approvals VALUES(?,?)').run(id,identity);});
 return {id,identity,bytes:store.get(id).snapshot.length};
}

test('new runs keep the identity a fully inline launch would have had',()=>fixture(async(store,controller)=>{
 const id=await controller.propose({source:'return 1;',args:null,workspace:store.project,origin:'origin',policy:{title:'t',workflows:catalog},models:{},baseline:null});
 const stored=JSON.parse(store.get(id).snapshot);expect(stored.policy.workflows).toBeUndefined();
 const {workflowRefs:_r,...rest}=stored.policy;expect(hash({...stored,policy:{...rest,workflows:catalog}})).toBe(store.get(id).identity);
 expect(runIdentity(store,stored)).toBe(store.get(id).identity);
 // A relaunch from stored references resolves the same sources and needs no inline copy.
 store.db.query("UPDATE runs SET state='failed' WHERE id=?").run(id);const next=await controller.relaunch(id);
 expect(loadWorkflows(store,JSON.parse(store.get(next).snapshot).policy)).toEqual(catalog);expect(store.get(next).identity).toBe(runIdentity(store,JSON.parse(store.get(next).snapshot)));
}),20000);

test('inline catalog migration shrinks settled runs, keeps identity and approval, and skips live or unverifiable runs',()=>fixture(async(store,controller)=>{
 const settled:{id:string;identity:string;bytes:number}[]=[];for(let n=0;n<5;n++)settled.push(await legacyRun(store,controller,n%2?'failed':'succeeded'));
 const live=await legacyRun(store,controller,'running');
 const extra=await legacyRun(store,controller,'succeeded',catalog.map(w=>({...w,note:'kept'})));
 const tampered=await legacyRun(store,controller,'succeeded');store.db.query("UPDATE runs SET identity='0' WHERE id=?").run(tampered.id);
 const pages=()=>(store.db.query('PRAGMA page_count').get() as {page_count:number}).page_count,before=pages();
 let cursor=0,migrated=0,skipped=0;for(;;){const result=store.migrateCatalogs(cursor,3);migrated+=result.migrated;skipped+=result.skipped;cursor=result.cursor;if(result.done)break;}
 expect(migrated).toBe(5);expect(skipped).toBe(3);expect(pages()).toBeLessThanOrEqual(before);
 for(const run of settled){const row=store.get(run.id),snapshot=JSON.parse(row.snapshot);
  expect(row.identity).toBe(run.identity);expect(row.snapshot.length).toBeLessThan(run.bytes/10);expect(snapshot.policy.workflows).toBeUndefined();
  expect(runIdentity(store,snapshot)).toBe(run.identity);expect(loadWorkflows(store,snapshot.policy)).toEqual(catalog);
  expect((store.db.query('SELECT identity FROM workflow_approvals WHERE run_id=?').get(run.id) as {identity:string}).identity).toBe(row.identity);}
 // Shared sources are stored once; live, extended and mismatched snapshots stay byte-for-byte inline.
 expect((store.db.query('SELECT COUNT(*) AS n FROM workflow_sources').get() as {n:number}).n).toBe(4);
 for(const run of [live,extra,tampered])expect(store.get(run.id).snapshot.length).toBe(run.bytes);
 // Idempotent: a second pass finds nothing left to migrate.
 expect(store.migrateCatalogs(0,50)).toMatchObject({migrated:0,skipped:3,done:true});
 // A missing source is detected, not silently replaced: the identity check fails closed.
 store.db.query('DELETE FROM workflow_sources').run();expect(()=>runIdentity(store,JSON.parse(store.get(settled[0]!.id).snapshot))).toThrow('HISTORY_CORRUPT');
}),30000);
