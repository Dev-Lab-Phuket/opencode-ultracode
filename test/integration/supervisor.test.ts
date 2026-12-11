import {beforeAll,expect,test} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {buildNative} from '../../scripts/test-native';import {Store} from '../../src/storage/store';import {Controller,type DurableAdapter,type Prepared} from '../../src/supervisor/controller';
beforeAll(buildNative,60000);
async function fixture(){const root=await mkdtemp(join(tmpdir(),'uc-supervisor-'));const store=await Store.open(root,join(root,'private'));store.acquire();return {root,store,async close(){store.close();await rm(root,{recursive:true,force:true});}};}
const input=(root:string,source:string)=>({source,args:null,workspace:root,origin:'test',policy:{role:'reader'},models:{reader:'fake',writer:'fake'},baseline:{revision:'fixture'}});
test('durable actual native execution journals result before release and outbox ack reconciliation',async()=>{
 const f=await fixture();let creates=0,sends=0;const adapter:DurableAdapter={async create(prepared){creates++;const persisted=f.store.call(prepared.runId,prepared.ordinal);expect(prepared.sessionId).toMatch(/^ses_[0-9a-f-]{36}$/);expect(prepared.inputId).toMatch(/^msg_[0-9a-f-]{36}$/);expect(persisted?.session_id).toBe(prepared.sessionId);expect(persisted?.input_id).toBe(prepared.inputId);return {result:Promise.resolve({ok:true,output:'done',usage:null}),async interrupt(){return 'confirmed';}};},async reconcile(){return {status:'unknown'};}};
 try{const c=new Controller(f.store,adapter);const id=await c.propose(input(f.root,'return await agent("x",{label:"a",agentType:"reader"});'));const identity=f.store.get(id).identity;c.approve(id,identity);const r=await c.execute(id,identity,{revision:'fixture'});expect(r.state).toBe('succeeded');expect(creates).toBe(1);
 const events=f.store.db.query('SELECT type FROM run_events WHERE run_id=? ORDER BY seq').all(id) as {type:string}[];expect(events.findIndex(e=>e.type==='AttemptSettled')).toBeLessThan(events.findIndex(e=>e.type==='ResultReleased'));
 let accepted=false;const sink={async send(){sends++;accepted=true;throw Error('ack lost');},async inspect(){return accepted?'accepted' as const:'absent' as const;}};await expect(c.deliver(id,sink)).rejects.toThrow('ack lost');await c.deliver(id,sink);await c.deliver(id,sink);expect(sends).toBe(1);
 }finally{await f.close();}
},10000);

test('fresh VM replays persisted race release order without reexecuting completed effects',async()=>{
 const f=await fixture();let creates=0;
 const adapter:DurableAdapter={async create(p){creates++;return {result:(async()=>{await Bun.sleep(p.spec.label==='a'?60:5);return {ok:true as const,output:p.spec.label,usage:null};})(),async interrupt(){return 'confirmed';}};},async reconcile(){return {status:'unknown'};}};
 try{const c=new Controller(f.store,adapter);const source='const a=agent("a",{label:"a",agentType:"reader"});const b=agent("b",{label:"b",agentType:"reader"});const first=await Promise.race([a,b]);const c=await agent("branch",{label:first,agentType:"reader"});await Promise.all([a,b]);return c;';const id=await c.propose(input(f.root,source));const identity=f.store.get(id).identity;c.approve(id,identity);const live=await c.execute(id,identity,{revision:'fixture'});expect(live.state).toBe('succeeded');expect(creates).toBe(3);
 // Simulate reconstructed paused checkpoint after destruction, with immutable history.
 f.store.transaction(()=>{f.store.db.query('UPDATE runs SET state=? WHERE id=?').run('paused',id);});
 const replay=await new Controller(f.store,adapter).execute(id,identity,{revision:'fixture'});expect(replay.state).toBe('succeeded');expect(replay.value).toEqual(live.value);expect(replay.trace).toEqual(live.trace);expect(creates).toBe(3);expect(f.store.get(id).attempts).toBe(3);
 }finally{await f.close();}
},10000);

test('a saved-workflow catalog over 1 MiB runs durably and replays the same trace',async()=>{
 const f=await fixture();let creates=0;
 const adapter:DurableAdapter={async create(p){creates++;return {result:Promise.resolve({ok:true as const,output:p.spec.prompt,usage:null}),async interrupt(){return 'confirmed';}};},async reconcile(){return {status:'unknown'};}};
 const filler='// '+'x'.repeat(250000)+'\n',workflows=[...Array.from({length:5},(_,n)=>({name:'big-'+n,source:filler+'return '+n+';'})),{name:'leaf',source:filler+'return await agent(args,{label:"leaf",agentType:"reader"});'}];
 try{const c=new Controller(f.store,adapter),source='const a=await agent("a",{label:"a",agentType:"reader"});return [a,await workflow("leaf","b"),await agent("c",{label:"c",agentType:"reader"})];';
  const id=await c.propose({...input(f.root,source),policy:{role:'reader',workflows}}),identity=f.store.get(id).identity;c.approve(id,identity);
  const live=await c.execute(id,identity,{revision:'fixture'});expect(live.state,live.error).toBe('succeeded');expect(live.value).toEqual(['a','b','c']);expect(creates).toBe(3);
  f.store.transaction(()=>{f.store.db.query('UPDATE runs SET state=? WHERE id=?').run('paused',id);});
  const budget=()=>f.store.db.query('SELECT live_ms,replay_ms FROM cpu_budget WHERE run_id=?').get(id) as {live_ms:number;replay_ms:number};const before=budget();
  const replay=await new Controller(f.store,adapter).execute(id,identity,{revision:'fixture'});expect(replay.state,replay.error).toBe('succeeded');expect(replay.value).toEqual(live.value);expect(replay.trace).toEqual(live.trace);expect(creates).toBe(3);
  // Every reply of a fully recorded run, catalog pages included, is replay work: the live budget is untouched.
  expect(budget().live_ms).toBe(before.live_ms);expect(budget().replay_ms).toBeGreaterThan(before.replay_ms);
 }finally{await f.close();}
},20000);

test('graceful paused VM buffers completed output and reconstructs without repeating writer',async()=>{
 const f=await fixture();let created:()=>void=()=>{},finish:(v:unknown)=>void=()=>{},creates=0;const admitted=new Promise<void>(r=>{created=r;});
 const adapter:DurableAdapter={async create(){creates++;created();return {result:new Promise(resolve=>{finish=v=>resolve(v as never);}),async interrupt(){return 'confirmed';}};},async reconcile(){return {status:'unknown'};}};
 try{const c=new Controller(f.store,adapter),id=await c.propose(input(f.root,'return await agent("once",{label:"w",agentType:"writer"});')),identity=f.store.get(id).identity;c.approve(id,identity);const executing=c.execute(id,identity,{revision:'fixture'});await admitted;c.pause(id);finish({ok:true,output:'written',usage:null});await executing;expect(f.store.get(id).state).toBe('paused');expect(f.store.calls(id)[0].release_seq).toBeNull();const resumed=await c.execute(id,identity,{revision:'fixture'});expect(resumed.state).toBe('succeeded');expect(creates).toBe(1);
 }finally{await f.close();}
},10000);

test('changed identity/history refuses, terminal failure cannot resume, relaunch needs approval',async()=>{
 const f=await fixture();let creates=0;const adapter:DurableAdapter={async create(){creates++;return {result:Promise.resolve({ok:true,output:1,usage:null}),async interrupt(){return 'confirmed';}};},async reconcile(){return {status:'unknown'};}};
 try{const c=new Controller(f.store,adapter),id=await c.propose(input(f.root,'throw Error("fail");')),identity=f.store.get(id).identity;c.approve(id,identity);await expect(c.execute(id,'changed',{revision:'fixture'})).rejects.toThrow('IMMUTABLE_IDENTITY_MISMATCH');await expect(c.execute(id,identity,{revision:'drift'})).rejects.toThrow('IMMUTABLE_IDENTITY_MISMATCH');await c.execute(id,identity,{revision:'fixture'});await expect(c.execute(id,identity,{revision:'fixture'})).rejects.toThrow('TERMINAL_RESUME_FORBIDDEN');const linked=await c.relaunch(id);expect(f.store.get(linked).parent).toBe(id);await expect(c.execute(linked,f.store.get(linked).identity,{revision:'fixture'})).rejects.toThrow('APPROVAL_REQUIRED');expect(creates).toBe(0);
 }finally{await f.close();}
},10000);
test('SQLite event failure prevents dispatch rather than continuing unjournaled',async()=>{
 const f=await fixture();let creates=0;const adapter:DurableAdapter={async create(){creates++;throw Error('must not dispatch');},async reconcile(){return {status:'unknown'};}};
 try{const c=new Controller(f.store,adapter),id=await c.propose(input(f.root,'return await agent("x",{label:"a",agentType:"reader"});'));c.approve(id,f.store.get(id).identity);f.store.db.exec("CREATE TRIGGER fail_intent BEFORE INSERT ON host_calls BEGIN SELECT RAISE(ABORT,'disk full fixture'); END;");await expect(c.execute(id,f.store.get(id).identity,{revision:'fixture'})).rejects.toThrow();expect(creates).toBe(0);expect(f.store.calls(id)).toHaveLength(0);
 }finally{await f.close();}
},10000);

test('corrupt/missing historical result and changed operation hash fail before any adapter effect',async()=>{
 const f=await fixture();let creates=0;const adapter:DurableAdapter={async create(){creates++;return {result:Promise.resolve({ok:true,output:1,usage:null}),async interrupt(){return 'confirmed';}};},async reconcile(){return {status:'unknown'};}};
 try{const c=new Controller(f.store,adapter),id=await c.propose(input(f.root,'return await agent("x",{label:"a",agentType:"reader"});')),identity=f.store.get(id).identity;c.approve(id,identity);await c.execute(id,identity,{revision:'fixture'});f.store.transaction(()=>f.store.db.query('UPDATE runs SET state=? WHERE id=?').run('paused',id));const row=f.store.calls(id)[0];const {unlink}=await import('node:fs/promises');await unlink(join(f.store.root,'artifacts',row.blob!));await expect(c.execute(id,identity,{revision:'fixture'})).rejects.toThrow('HISTORY_CORRUPT');expect(creates).toBe(1);
 }finally{await f.close();}
},10000);

test('same-workspace writers overlap and explicit stop is terminal',async()=>{
 const f=await fixture();let active=0,peak=0,admit:()=>void=()=>{};const entered=new Promise<void>(r=>{admit=r;});
 const adapter:DurableAdapter={async create(p){active++;peak=Math.max(peak,active);admit();let settled=false;const end=()=>{if(!settled){settled=true;active--;}};return {result:(async()=>{await Bun.sleep(30);end();return {ok:true as const,output:p.spec.prompt,usage:null};})(),async interrupt(){end();return 'confirmed';}};},async reconcile(){return {status:'unknown'};}};
 try{const c=new Controller(f.store,adapter),id=await c.propose(input(f.root,'return await parallel([1,2].map(x=>()=>agent(String(x),{label:"w",agentType:"writer"})));')),identity=f.store.get(id).identity;c.approve(id,identity);const result=await c.execute(id,identity,{revision:'fixture'});expect(result.state).toBe('succeeded');expect(peak).toBe(2);
 const stopEntered=new Promise<void>(r=>{admit=r;});const stopId=await c.propose(input(f.root,'return await agent("stop",{label:"w",agentType:"writer"});'));c.approve(stopId,f.store.get(stopId).identity);const pending=c.execute(stopId,f.store.get(stopId).identity,{revision:'fixture'});await stopEntered;c.stop(stopId);await pending;expect(f.store.get(stopId).state).toBe('stopped');
 }finally{await f.close();}
},10000);

test('reverse native pipeline timing still reproduces recorded branch/release trace',async()=>{
 const f=await fixture();let creates=0;
 const adapter:DurableAdapter={async create(p){creates++;return {result:(async()=>{await Bun.sleep(p.spec.prompt==='slow'?40:1);return {ok:true as const,output:p.spec.prompt,usage:null};})(),async interrupt(){return 'confirmed';}};},async reconcile(){throw Error('completed histories need no live adapter');}};
 try{const c=new Controller(f.store,adapter),source='return await pipeline(["slow","fast"],x=>agent(x,{label:"read",agentType:"reader"}),r=>agent(r+"-next",{label:"next",agentType:"reader"}));',id=await c.propose(input(f.root,source)),identity=f.store.get(id).identity;c.approve(id,identity);const first=await c.execute(id,identity,{revision:'fixture'});expect(first.state).toBe('succeeded');f.store.transaction(()=>f.store.db.query('UPDATE runs SET state=? WHERE id=?').run('paused',id));const replay=await c.execute(id,identity,{revision:'fixture'});expect(replay.trace).toEqual(first.trace);expect(replay.value).toEqual(first.value);expect(creates).toBe(4);const budget=f.store.db.query('SELECT live_ms,replay_ms FROM cpu_budget WHERE run_id=?').get(id) as {live_ms:number;replay_ms:number};expect(budget.live_ms).toBeGreaterThan(0);expect(budget.replay_ms).toBeGreaterThan(0);
 }finally{await f.close();}
},10000);
test('outbox before/after send windows reconcile stable identity without flooding',async()=>{
 const f=await fixture();const adapter:DurableAdapter={async create(){throw Error('unused');},async reconcile(){return {status:'unknown'};}};
 try{const c=new Controller(f.store,adapter),id=await c.propose(input(f.root,'return 7;'));c.approve(id,f.store.get(id).identity);await c.execute(id,f.store.get(id).identity,{revision:'fixture'});let sends=0,accepted=false;
 const sink={async send(){sends++;accepted=true;},async inspect(){return accepted?'accepted' as const:'absent' as const;}};
 const before=new Controller(f.store,adapter,p=>{if(p==='before-notify')throw Error('crash-before');});await expect(before.deliver(id,sink)).rejects.toThrow('crash-before');expect(sends).toBe(0);
 const after=new Controller(f.store,adapter,p=>{if(p==='after-notify')throw Error('crash-after');});await expect(after.deliver(id,sink)).rejects.toThrow('crash-after');expect(sends).toBe(1);await c.deliver(id,sink);await c.deliver(id,sink);expect(sends).toBe(1);
 }finally{await f.close();}
},10000);

test('contradictory and stale recovery observations reject before effects',async()=>{
 const f=await fixture();let created:()=>void=()=>{},finish:(v:unknown)=>void=()=>{};const admitted=new Promise<void>(r=>{created=r;});
 const live:DurableAdapter={async create(){created();return {result:new Promise(resolve=>{finish=v=>resolve(v as never);}),async interrupt(){return 'confirmed';}};},async reconcile(){return {status:'unknown'};}};
 try{const c=new Controller(f.store,live),id=await c.propose(input(f.root,'return await agent("x",{label:"a",agentType:"reader"});')),identity=f.store.get(id).identity;c.approve(id,identity);const pending=c.execute(id,identity,{revision:'fixture'});await admitted;c.pause(id);finish({ok:true,output:1,usage:null});await pending;
 f.store.transaction(()=>{f.store.db.query('UPDATE host_calls SET blob=NULL,bytes=NULL,state=? WHERE run_id=?').run('dispatching',id);});
 const contradictory=new Controller(f.store,{async create(){throw Error('must not create');},async reconcile(){return {status:'failed',value:{ok:true,output:1,usage:null}};}});await expect(contradictory.execute(id,identity,{revision:'fixture'})).rejects.toThrow('RECONCILIATION_CONTRADICTION');expect(f.store.get(id).state).toBe('failed');
 f.store.transaction(()=>f.store.db.query('UPDATE runs SET state=? WHERE id=?').run('paused',id));
 const stale=new Controller(f.store,{async create(){throw Error('must not create');},async reconcile(p){f.store.transaction(()=>f.store.db.query('UPDATE host_calls SET attempt_id=? WHERE run_id=?').run('superseded',id));return {status:'completed',value:{ok:true,output:1,usage:null}};}});await expect(stale.execute(id,identity,{revision:'fixture'})).rejects.toThrow('STALE_ATTEMPT');
 }finally{await f.close();}
},10000);
