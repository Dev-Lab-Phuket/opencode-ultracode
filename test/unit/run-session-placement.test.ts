import {expect,test} from 'bun:test';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {join} from 'node:path';import {tmpdir} from 'node:os';
import {Store} from '../../src/storage/store';
import {RunSessions} from '../../src/host/run-session';
import {RELAY_MODEL,RELAY_PROVIDER} from '../../src/host/relay';
import {Controller} from '../../src/supervisor/controller';
import {deliveryText} from '../../src/storage/digests';

// Regression: runs in another worktree created their agents without a parent. The run session now moves into
// the run workspace before any agent exists; layouts already recorded for a run never change.
type Prompt={id:string;sessionID:string;text:string};
type Fake={sessions:Map<string,{id:string;parentID?:string;location:{directory:string}}>;moves:number;move?:boolean;failMove?:boolean;failGet?:string;options:Record<string,unknown>;context:()=>unknown[];prompts:Prompt[];onPrompt?:(prompt:Prompt)=>Promise<void>;legacySends:number;active?:boolean};
async function fixture(fn:(s:Store,f:Fake,dirs:{lead:string;track:string},runs:RunSessions)=>Promise<void>,fake:Partial<Fake>={}){
 const root=await mkdtemp(join(tmpdir(),'uc-placement-')),s=await Store.open(root,join(root,'data'));s.acquire();
 const lead=join(root,'lead'),track=join(root,'track');await mkdir(lead);await mkdir(track);
 const f:Fake={sessions:new Map([['lead',{id:'lead',location:{directory:lead}}]]),moves:0,move:true,options:{},context:()=>[],prompts:[],legacySends:0,...fake};
 const session:any={
  get:async({sessionID}:{sessionID:string})=>{if(f.failGet===sessionID)throw Error('HOST_READ_FAILED');const v=f.sessions.get(sessionID);if(!v)throw Error('NotFound');return structuredClone(v);},
  create:async(input:any)=>{f.sessions.set(input.id,{id:input.id,parentID:input.parentID,location:{directory:f.sessions.get(input.parentID)?.location.directory??input.location.directory}});return f.sessions.get(input.id);},
  prompt:async(input:Prompt)=>{f.prompts.push(input);await f.onPrompt?.(input);return {};},context:async()=>f.context(),
 };
 if(f.move)session.move=async({sessionID,directory}:{sessionID:string;directory:string})=>{f.moves++;if(f.failMove)throw Error('MOVE_REJECTED');const v=f.sessions.get(sessionID)!;setTimeout(()=>{v.location={directory};},20);};
 const ctx:any={session,model:{list:async()=>[{providerID:RELAY_PROVIDER,id:RELAY_MODEL}]},location:{directory:lead},get options(){return f.options;}};
 const runs=new RunSessions(s,{host:()=>ctx,title:()=>'Track',active:()=>f.active??true,stop:()=>{},legacy:()=>({inspect:async()=>'unknown',send:async()=>{f.legacySends++;}})});
 try{await fn(s,f,{lead,track},runs);}finally{runs.detach();s.release();s.close();await rm(root,{recursive:true,force:true});}
}
const run=(s:Store,workspace:string)=>s.transaction(()=>s.db.query('INSERT INTO runs(id,identity,snapshot,state) VALUES(?,?,?,?)').run('run','h',JSON.stringify({origin:'lead',workspace}),'running'));
const session=(s:Store)=>(s.db.query("SELECT session_id FROM run_sessions WHERE run_id='run'").get() as {session_id:string}).session_id;
const events=(s:Store,type:string)=>s.db.query('SELECT payload FROM run_events WHERE run_id=? AND type=?').all('run',type) as {payload:string}[];
// Exercise placement without starting a relay turn.
const prepare=(runs:RunSessions)=>(runs as any).session('run') as Promise<string>;

test('a run in another worktree moves its run session there and records the placement once',()=>fixture(async(s,f,{track},runs)=>{
 run(s,track);const id=await prepare(runs);
 expect(f.sessions.get(id)).toMatchObject({parentID:'lead',location:{directory:track}});expect(f.moves).toBe(1);
 expect(runs.placedDirectory('run')).toBe(track);expect(events(s,'RunSessionPlaced')).toHaveLength(1);
 await prepare(runs);expect(f.moves).toBe(1);expect(events(s,'RunSessionPlaced')).toHaveLength(1);
}));
test('a run in the lead directory is never moved or marked placed',()=>fixture(async(s,f,{lead},runs)=>{
 run(s,lead);await prepare(runs);expect(f.moves).toBe(0);expect(runs.placedDirectory('run')).toBeUndefined();
}));
test('a run that already has agents keeps its detached layout',()=>fixture(async(s,f,{track},runs)=>{
 run(s,track);s.transaction(()=>s.db.query("INSERT INTO host_calls VALUES('run',1,'h','{}','a','unit','i','settled',NULL,NULL,NULL,1)").run());
 await prepare(runs);expect(f.moves).toBe(0);expect(runs.placedDirectory('run')).toBeUndefined();
}));
test('a host without session move, or a rejected move, keeps agents detached',async()=>{
 await fixture(async(s,f,{track},runs)=>{run(s,track);await prepare(runs);expect(runs.placedDirectory('run')).toBeUndefined();},{move:false});
 await fixture(async(s,f,{track},runs)=>{run(s,track);await prepare(runs);expect(f.moves).toBe(1);expect(runs.placedDirectory('run')).toBeUndefined();expect(events(s,'RunSessionPlacementFailed')).toHaveLength(1);},{failMove:true});
});
test('attachWorktreeAgents:false keeps new runs detached but never changes a run already placed',async()=>{
 await fixture(async(s,f,{track},runs)=>{run(s,track);await prepare(runs);expect(f.moves).toBe(0);expect(runs.placedDirectory('run')).toBeUndefined();},{options:{attachWorktreeAgents:false}});
 await fixture(async(s,f,{track},runs)=>{
  run(s,track);const id=await prepare(runs);s.transaction(()=>s.db.query("INSERT INTO host_calls VALUES('run',1,'h','{}','a','unit','i','settled',NULL,NULL,NULL,1)").run());
  f.options={attachWorktreeAgents:false};f.sessions.delete(id);await prepare(runs);
  expect(runs.placedDirectory('run')).toBe(track);expect(f.sessions.get(id)).toMatchObject({location:{directory:track}});expect(f.moves).toBe(2);
 });
});
test('a failed session read before placement falls back like a failed move; after placement it is fatal',()=>fixture(async(s,f,{track},runs)=>{
 run(s,track);s.transaction(()=>s.db.query("INSERT OR IGNORE INTO run_sessions VALUES('run','ses_fixed','relay',NULL)").run());
 f.sessions.set('ses_fixed',{id:'ses_fixed',parentID:'lead',location:{directory:join(track,'..','lead')}});f.failGet='ses_fixed';
 await expect((runs as any).placement('run','ses_fixed')).resolves.toBeUndefined();
 expect(events(s,'RunSessionPlacementFailed').map(e=>e.payload).join()).toContain('HOST_READ_FAILED');expect(runs.placedDirectory('run')).toBeUndefined();
 s.transaction(()=>s.event('run','RunSessionPlaced',{sessionId:'ses_fixed',directory:track}));
 await expect((runs as any).placement('run','ses_fixed')).rejects.toThrow('HOST_READ_FAILED');
}));
test('a placed run session that was recreated is moved back before its agents continue',()=>fixture(async(s,f,{track},runs)=>{
 run(s,track);const id=await prepare(runs);s.transaction(()=>s.db.query("INSERT INTO host_calls VALUES('run',1,'h','{}','a','unit','i','settled',NULL,NULL,NULL,1)").run());
 f.sessions.delete(id);await prepare(runs);expect(f.sessions.get(id)).toMatchObject({parentID:'lead',location:{directory:track}});expect(f.moves).toBe(2);
 f.failMove=true;f.sessions.delete(id);await expect(prepare(runs)).rejects.toThrow('MOVE_REJECTED');
}));

const cut={id:'cut',type:'compaction',status:'completed',reason:'auto',time:{created:2}};
test('an existing compacted relay resumes its held turn with the recorded parent',()=>fixture(async(s,f,{lead},runs)=>{
 run(s,lead);const relay=await prepare(runs);s.transaction(()=>s.db.query("INSERT INTO host_calls VALUES('run',1,'h','{}','a','unit','i','settled',NULL,NULL,NULL,1)").run());
 f.context=()=>[cut];expect(await runs.prepare('run')).toBe(relay);
 expect(f.prompts).toEqual([expect.objectContaining({sessionID:relay,text:'Continue reporting this Ultracode workflow.'})]);expect(f.sessions.get(relay)?.parentID).toBe('lead');
 f.context=()=>{throw Error('HOST_CONTEXT_FAILED');};await expect(runs.prepare('run')).rejects.toThrow('HOST_CONTEXT_FAILED');
}));

for(const scenario of ['reported','no-later-idle','incomplete','mismatch','missing','legacy-null'] as const)test('relay outbox uses positive compacted delivery evidence: '+scenario,()=>fixture(async(s,f,{lead},runs)=>{
 run(s,lead);const relay=await prepare(runs);
 const interrupted=new Controller(s,{async create(){throw Error('unexpected create');},async reconcile(){return {status:'unknown'};}},point=>{if(point==='before-notify')throw Error('fixture stopped before send');});
 const id=await interrupted.prepareDelivery('run',{result:'delivered'});const delivery=runs.delivery('run');
 await expect(interrupted.deliver('run',delivery)).rejects.toThrow('fixture stopped before send');
 s.transaction(()=>s.db.query('UPDATE run_sessions SET delivery_id=? WHERE run_id=?').run(scenario==='legacy-null'?null:id,'run'));
 const text=deliveryText(s,id)!,answer={type:'assistant',id:'answer',time:{created:4,...(scenario==='incomplete'?{}:{completed:5})},content:[{type:'text',text:scenario==='mismatch'?text+' changed':text}]};
 const idle={type:'idle',id:'idle',time:{created:scenario==='no-later-idle'?3:6}};
 f.context=()=>[cut,...(scenario==='no-later-idle'?[idle,answer]:scenario==='missing'||scenario==='legacy-null'?[idle]:[answer,idle])];
 const accepted=scenario==='reported'||scenario==='no-later-idle';
 expect(await delivery.inspect(id)).toBe(accepted?'accepted':'unknown');
 expect(await runs.answer(relay)).toBe(scenario==='legacy-null'?undefined:scenario==='reported'?'This workflow already reported its result.':accepted?text:'This workflow’s result delivery could not be verified.');
 const resumed=new Controller(s,interrupted.adapter);
 if(accepted)await resumed.deliver('run',delivery);else await expect(resumed.deliver('run',delivery)).rejects.toThrow('DELIVERY_UNKNOWN');
 expect(s.db.query('SELECT state FROM completion_deliveries WHERE id=?').get(id)).toEqual({state:accepted?'accepted':'sending'});
 expect(f.prompts).toHaveLength(0);expect(f.legacySends).toBe(0);
}));

test('a compacted relay sends once after restarting from before-notify',()=>fixture(async(s,f,{lead},runs)=>{
 run(s,lead);const relay=await prepare(runs);
 const interrupted=new Controller(s,{async create(){throw Error('unexpected create');},async reconcile(){return {status:'unknown'};}},point=>{if(point==='before-notify')throw Error('fixture stopped before send');});
 const id=await interrupted.prepareDelivery('run',{result:'delivered'}),text=deliveryText(s,id)!;
 s.transaction(()=>s.db.query("UPDATE runs SET state='succeeded' WHERE id='run'").run());f.active=false;
 f.context=()=>[cut];
 await expect(interrupted.deliver('run',runs.delivery('run'))).rejects.toThrow('fixture stopped before send');
 expect(f.prompts).toHaveLength(0);expect(await runs.answer(relay)).toBeUndefined();
 f.onPrompt=async({id,sessionID,text:prompt})=>{
  const user={type:'user',id,text:prompt};f.context=()=>[cut,user];
  expect(await runs.answer(sessionID)).toBe(text);
  f.context=()=>[cut,user,{type:'assistant',id:'answer',time:{completed:5},content:[{type:'text',text}]},{type:'idle',id:'idle'}];
 };
 const resumed=new Controller(s,interrupted.adapter),delivery=runs.delivery('run');
 await resumed.deliver('run',delivery);
 expect(s.db.query('SELECT state FROM completion_deliveries WHERE id=?').get(id)).toEqual({state:'accepted'});
 await resumed.deliver('run',delivery);
 expect(f.prompts).toHaveLength(1);expect(f.legacySends).toBe(0);
}));

test('a compacted relay sends its first result but does not repeat it after the answer and idle are cut away',()=>fixture(async(s,f,{lead},runs)=>{
 run(s,lead);const relay=await prepare(runs);
 const controller=new Controller(s,{async create(){throw Error('unexpected create');},async reconcile(){return {status:'unknown'};}});
 const id=await controller.prepareDelivery('run',{result:'delivered'}),text=deliveryText(s,id)!,delivery=runs.delivery('run');
 s.transaction(()=>s.db.query("UPDATE runs SET state='succeeded' WHERE id='run'").run());f.active=false;
 f.context=()=>[cut];expect(await runs.answer(relay)).toBeUndefined();
 f.onPrompt=async({id,sessionID,text:prompt})=>{
  f.context=()=>[cut,{type:'user',id:'unrelated-wake',text:prompt}];
  expect(await runs.answer(sessionID)).toBe('This workflow’s result delivery could not be verified.');
  const user={type:'user',id,text:prompt};f.context=()=>[cut,user];
  expect(await runs.answer(sessionID)).toBe(text);
  f.context=()=>[cut,user,{type:'assistant',id:'answer',time:{completed:5},content:[{type:'text',text}]},{type:'idle',id:'idle'}];
 };
 await controller.deliver('run',delivery);
 expect(await runs.answer(relay)).toBe('This workflow already reported its result.');
 f.context=()=>[{...cut,id:'later-cut'},{type:'user',id:'wake',text:'Continue reporting this Ultracode workflow.'}];
 expect(await delivery.inspect(id)).toBe('unknown');
 expect(await runs.answer(relay)).toBe('This workflow’s result delivery could not be verified.');
 expect(f.prompts).toHaveLength(1);expect(f.legacySends).toBe(0);
}));
