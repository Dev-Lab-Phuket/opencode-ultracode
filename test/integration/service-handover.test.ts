import {expect,test} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {projectOwner,canonicalProject,handoverInProgress,type Retirement} from '../../src/host/project-owner';
import {ControlService,type ServiceDependencies} from '../../src/control/service';
import {PLUGIN_VERSION,SERVICE_PROTOCOL,newerVersion} from '../../src/host/version';
import {Store} from '../../src/storage/store';
import {projectRoute} from '../../src/host/project-route';
import {withDeliveryLock} from '../../src/supervisor/delivery-lock';
import {installOwnershipBoundary} from '../../src/host/ownership';

// Regression: a project's shared service stayed on the plugin version that created it until every location of the
// project unloaded, so a plugin update never reached long-lived projects without an OpenCode restart.
type Opening={store:Store;refs:number;version?:string;protocol?:number;retirement?:unknown;retired?:boolean};
const openings=(globalThis as typeof globalThis&{[key:symbol]:unknown})[Symbol.for('ultracode.project-owners.v1')] as Map<string,Promise<Opening>>;
async function opening(directory:string,data:string){return openings.get(resolve(data)+'|'+await canonicalProject(directory))!;}
async function project(){const root=await mkdtemp(join(tmpdir(),'uc-service-handover-'));return {root,data:join(root,'data'),async cleanup(){await rm(root,{recursive:true,force:true});}};}
/** Makes the live opening look as if an older plugin version created it. */
async function age(root:string,data:string,version='0.0.1'){(await opening(root,data)).version=version;}
const retirement=(store:Store,runs:string[]=[],count?:{n:number}):Retirement=>({active:()=>runs,async retire(){if(count)count.n++;store.release();}});

test('versions compare by semver and only newer versions take over',()=>{
 expect(newerVersion('0.1.0-preview.90','0.1.0-preview.89')).toBe(true);
 expect(newerVersion('0.1.0-preview.89','0.1.0-preview.90')).toBe(false);
 expect(newerVersion('0.1.0-preview.89','0.1.0-preview.89')).toBe(false);
 expect(newerVersion('0.1.0','0.1.0-preview.99')).toBe(true);
 expect(newerVersion('garbage','0.1.0')).toBe(false);
 expect(typeof PLUGIN_VERSION).toBe('string');expect(SERVICE_PROTOCOL).toBe(1);
});

test('a newer version takes an older stamped project over once; the old connection is fenced and read-only',async()=>{
 const p=await project();
 try{
  const old=await projectOwner(p.root,p.data),oldEpoch=old.store.assertOwner().epoch,count={n:0};let closed=0;
  old.retirement(retirement(old.store,['run-a'],count));
  await age(p.root,p.data);
  // Two locations of the new version load at once: one handover, one shared store.
  const [a,b]=await Promise.all([projectOwner(p.root,p.data),projectOwner(p.root,p.data)]);
  expect(count.n).toBe(1);expect(a.store).toBe(b.store);expect(a.store).not.toBe(old.store);
  expect(a.store.assertOwner().epoch).toBe(oldEpoch+1);
  expect(a.handedOver()).toEqual({from:'0.0.1',runs:['run-a']});expect(b.handedOver()).toBeUndefined();
  // The old version's writes fail with a reload message; raw writes are refused by SQLite itself.
  expect(old.store.retired).toBe(true);
  expect(()=>old.store.transaction(()=>{})).toThrow('ULTRACODE_HANDED_OVER');
  expect(()=>old.store.db.query("UPDATE owners SET pid=pid").run()).toThrow();
  // Its ownership checks follow the new owner, so its session hooks keep guarding the new owner's agents.
  expect(old.store.assertOwner()).toEqual(a.store.assertOwner());
  // The old version's last location unloads without closing or releasing the new owner.
  await old.dispose(async()=>{closed++;});expect(closed).toBe(0);
  a.store.assertOwner();expect(old.store.assertOwner()).toEqual(a.store.assertOwner());
  await b.dispose(async()=>{closed++;});expect(closed).toBe(0);
  await a.dispose(async()=>{closed++;a.store.release();a.store.close();});expect(closed).toBe(1);
 }finally{await p.cleanup();}
},15000);

test('a chain of handovers keeps every retired connection answering for the current owner',async()=>{
 const p=await project();
 try{
  const first=await projectOwner(p.root,p.data);first.retirement(retirement(first.store));await age(p.root,p.data,'0.0.1');
  const second=await projectOwner(p.root,p.data);second.retirement(retirement(second.store));await age(p.root,p.data,'0.0.2');
  const third=await projectOwner(p.root,p.data);
  expect(first.store.assertOwner()).toEqual(third.store.assertOwner());expect(second.store.assertOwner()).toEqual(third.store.assertOwner());
  await first.dispose(async()=>{throw Error('must not close');});await second.dispose(async()=>{throw Error('must not close');});
  await third.dispose(async()=>{third.store.release();third.store.close();});
 }finally{await p.cleanup();}
});

test('equal, newer, unstamped and disabled cases join the running service',async()=>{
 const p=await project();
 try{
  for(const [label,prepare,options] of [
   ['equal version',async()=>{},{}],
   ['older joiner',async()=>age(p.root,p.data,'999.0.0'),{}],
   ['unstamped legacy',async()=>{const o=await opening(p.root,p.data);delete o.version;delete o.protocol;},{}],
   ['other protocol',async()=>{const o=await opening(p.root,p.data);o.version='0.0.1';o.protocol=SERVICE_PROTOCOL+1;},{}],
   ['handover disabled',async()=>age(p.root,p.data),{handover:false}],
  ] as const){
   const first=await projectOwner(p.root,p.data),count={n:0};first.retirement(retirement(first.store,[],count));await prepare();
   const second=await projectOwner(p.root,p.data,undefined,options);
   expect(second.store,label).toBe(first.store);expect(count.n,label).toBe(0);expect(first.store.retired,label).toBe(false);
   await second.dispose(async()=>{throw Error('not last');});
   await first.dispose(async()=>{first.store.release();first.store.close();});
  }
 }finally{await p.cleanup();}
},15000);

test('a newer version waits for an older service still setting up, then takes it over',async()=>{
 const p=await project();
 try{
  const old=await projectOwner(p.root,p.data),count={n:0};await age(p.root,p.data);
  const joining=projectOwner(p.root,p.data);await Bun.sleep(200);expect(count.n).toBe(0);
  // The older service finishes its setup and only then offers retirement.
  old.retirement(retirement(old.store,[],count));
  const next=await joining;expect(count.n).toBe(1);expect(next.store).not.toBe(old.store);
  await old.dispose(async()=>{throw Error('must not close');});await next.dispose(async()=>{next.store.release();next.store.close();});
 }finally{await p.cleanup();}
});

test('a retirement that throws or never finishes still hands the project over within the bound',async()=>{
 const p=await project();
 try{
  const old=await projectOwner(p.root,p.data),epoch=old.store.assertOwner().epoch;old.retirement({active:()=>['run-a'],async retire(){throw Error('RELEASE_FAILED');}});await age(p.root,p.data);
  const next=await projectOwner(p.root,p.data);
  expect(next.store.assertOwner().epoch).toBe(epoch+1);expect(next.handedOver()).toEqual({from:'0.0.1',runs:['run-a']});
  expect(()=>old.store.transaction(()=>{})).toThrow('ULTRACODE_HANDED_OVER');
  await old.dispose(async()=>{throw Error('must not close');});
  await next.dispose(async()=>{next.store.release();next.store.close();});
 }finally{await p.cleanup();}
});

test('a successor that cannot open leaves the older service running and its locations joined',async()=>{
 const p=await project();const open=Store.open;
 try{
  const old=await projectOwner(p.root,p.data),count={n:0};old.retirement(retirement(old.store,[],count));await age(p.root,p.data);
  (Store as unknown as {open:unknown}).open=async()=>{throw Error('OPEN_FAILED');};
  const joined=await projectOwner(p.root,p.data).finally(()=>{(Store as unknown as {open:unknown}).open=open;});
  expect(joined.store).toBe(old.store);expect(count.n).toBe(0);expect(old.store.retired).toBe(false);old.store.assertOwner();
  expect(handoverInProgress(old.store.root)).toBe(false);
  await joined.dispose(async()=>{throw Error('not last');});await old.dispose(async()=>{old.store.release();old.store.close();});
 }finally{(Store as unknown as {open:unknown}).open=open;await p.cleanup();}
});

test('failed takeover acquisition and cleanup never strand request admission',async()=>{
 const p=await project(),open=Store.open;let unblock!:()=>void;const paused=new Promise<void>(resolve=>{unblock=resolve;});
 try{
  const old=await projectOwner(p.root,p.data),route=projectRoute<number>(old.store.root);route.publish(1);
  old.retirement({prepare:()=>route.prepare(),active:()=>[],async retire(){route.clear(1);old.store.release();}});await age(p.root,p.data);
  let injected=false;
  Store.open=async(...args:Parameters<typeof Store.open>)=>{
   const store=await open(...args);if(!injected){injected=true;const close=store.close.bind(store);store.acquire=()=>{throw Error('ACQUIRE_INJECTED');};store.close=()=>{close();throw Error('CLOSE_INJECTED');};await paused;}return store;
  };
  const takingOver=projectOwner(p.root,p.data);for(let i=0;i<100&&!injected;i++)await Bun.sleep(5);expect(injected).toBe(true);
  // Admission stays closed while the successor is paused, so the request cannot reach the old endpoint early.
  let finished=false,handled=false;const queued=route.run(value=>{handled=true;return value;}).then(()=>undefined,(error:unknown)=>error).finally(()=>{finished=true;});
  await Bun.sleep(25);expect(handled).toBe(false);expect(finished).toBe(false);
  unblock();const next=await takingOver;
  for(let i=0;i<100&&!finished;i++)await Bun.sleep(5);expect(finished).toBe(true);
  // Retirement cleared the old endpoint and the failed acquisition released admission without publishing one.
  expect(handled).toBe(false);expect(String(await queued)).toContain('ULTRACODE_SERVICE_UNAVAILABLE');
  next.store.assertOwner();expect(handoverInProgress(next.store.root)).toBe(false);
  await old.dispose(async()=>{});await next.dispose(async()=>{next.store.release();next.store.close();});
 }finally{unblock();Store.open=open;await p.cleanup();}
},10000);

test('completion delivery is serialized across connections of one project',async()=>{
 const p=await project();
 try{
  const a=await Store.open(p.root,p.data),b=await Store.open(p.root,p.data);const order:string[]=[];let finish:()=>void=()=>{};const gate=new Promise<void>(r=>{finish=r;});
  const first=withDeliveryLock(a,'run',async()=>{order.push('old start');await gate;order.push('old end');});
  const second=withDeliveryLock(b,'run',async()=>{order.push('new');});
  await Bun.sleep(50);expect(order).toEqual(['old start']);finish();await Promise.all([first,second]);
  expect(order).toEqual(['old start','old end','new']);a.close();b.close();
 }finally{await p.cleanup();}
});

test('a successor replaces guards of a handed-over connection; agents wait for it during the handover',async()=>{
 const p=await project();
 try{
  const old=await projectOwner(p.root,p.data);old.retirement(retirement(old.store));
  const hooks:Record<string,(event:{sessionID:string})=>Promise<void>>={};
  const ctx=(name:string)=>({tool:{hook:async(_:string,fn:never)=>{hooks[name+':tool']=fn;}},session:{hook:async(_:string,fn:never)=>{hooks[name+':context']=fn;}},permission:{hook:async(_:string,fn:never)=>{hooks[name+':permission']=fn;}}}) as never;
  const before=await installOwnershipBoundary(ctx('old'),old.store);let oldCalls=0;const releaseOld=before.authorize('ses_child',async()=>{oldCalls++;});
  await age(p.root,p.data);const next=await projectOwner(p.root,p.data);
  expect(handoverInProgress(next.store.root)).toBe(true);
  // A guard the old connection still holds is superseded by the successor, not a duplicate owner.
  let newCalls=0;const after=await installOwnershipBoundary(ctx('new'),next.store);
  after.authorize('ses_child',async()=>{newCalls++;})();releaseOld();
  // Both guards are gone now (the old task settled, the successor has not bound yet): hooks wait instead of failing.
  const pending=hooks['old:tool']!({sessionID:'ses_child'});
  await Bun.sleep(150);after.authorize('ses_child',async()=>{newCalls++;});
  await pending;expect(newCalls).toBe(1);expect(oldCalls).toBe(0);
  await hooks['new:tool']!({sessionID:'ses_child'});expect(newCalls).toBe(2);
  expect(()=>after.authorize('ses_child',async()=>{})).toThrow('DUPLICATE_NATIVE_OWNER');
  await old.dispose(async()=>{throw Error('must not close');});await next.dispose(async()=>{next.store.release();next.store.close();});
 }finally{await p.cleanup();}
});

test('handed-over runs continue in their agent session as a migration, not a restart',async()=>{
 const p=await project();
 try{
  const old=await projectOwner(p.root,p.data);let creates=0,reconciles=0;let release:()=>void=()=>{};const held=new Promise<void>(r=>{release=r;});let started:()=>void=()=>{};const running=new Promise<void>(r=>{started=r;});
  const deps=(store:Store):ServiceDependencies=>({
   async propose(c){const id=await c.propose({source:'return await agent("x",{label:"a",agentType:"writer"});',args:null,workspace:p.root,origin:'origin',policy:{},models:{},baseline:null});return {id,identity:store.get(id).identity,baseline:null};},
   async adapter(_id,autoResume){
    expect(autoResume).toBe(false);
    return {
     async create(_p,signal){creates++;started();return {result:new Promise((resolveResult,reject)=>{signal.addEventListener('abort',()=>reject(Error('ABORTED')),{once:true});void held.then(()=>resolveResult({ok:true,output:'done',usage:null}));}),async interrupt(){return 'unknown' as const;}};},
     // The agent session kept running through the handover: the new owner observes it instead of starting another.
     async reconcile(){reconciles++;return {status:'running' as const,attempt:{result:held.then(()=>({ok:true as const,output:'done',usage:null})),async interrupt(){return 'unknown' as const;}}};},
    };
   },
   delivery(){return {async send(){},async inspect(){return 'accepted' as const;}};},async baseline(){return null;},
  });
  const before=new ControlService(old.store,deps(old.store));
  old.retirement({active:()=>before.activeRuns(),retire:()=>before.retire()});
  const proposal=await before.propose({});await before.approve(proposal.id,1,{async assert(){}});await running;
  await age(p.root,p.data);
  const next=await projectOwner(p.root,p.data),handed=next.handedOver()!;
  expect(handed.runs).toEqual([proposal.id]);
  expect(next.store.head(proposal.id).state).toBe('recovering');
  const after=new ControlService(next.store,deps(next.store));
  expect(after.adoptHandedOver(handed.runs,handed.from,PLUGIN_VERSION)).toEqual([proposal.id]);
  // Nothing else needs a restart: the adopted run is already driven.
  expect(after.resumeUnowned()).toEqual([]);
  release();await after.wait(proposal.id);
  expect(next.store.get(proposal.id).state).toBe('succeeded');
  expect(creates).toBe(1);expect(reconciles).toBe(1);
  const types=(next.store.db.query('SELECT type FROM run_events WHERE run_id=? ORDER BY seq').all(proposal.id) as {type:string}[]).map(r=>r.type);
  expect(types).toContain('ServiceHandedOver');expect(types).not.toContain('AutoResumed');
  expect(after.restartCount(proposal.id)).toBe(0);
  const event=next.store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='ServiceHandedOver'").get(proposal.id) as {payload:string};
  expect(JSON.parse(event.payload)).toEqual({from:'0.0.1',to:PLUGIN_VERSION});
  // The retired service never starts maintenance again.
  before.startRetention();expect(before.retentionScheduler?.scheduled??false).toBe(false);
  await old.dispose(async()=>{throw Error('must not close');});
  await next.dispose(()=>after.close());
 }finally{await p.cleanup();}
},20000);
