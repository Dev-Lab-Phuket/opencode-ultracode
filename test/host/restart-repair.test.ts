import {expect,test} from 'bun:test';
import {resolve,join} from 'node:path';
import {readdir} from 'node:fs/promises';
import {Database} from 'bun:sqlite';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
const unwrap=(v:any)=>v?.data??v;
for(const role of ['reviewer','writer'])test('restart with recorded but unadmitted output repair: '+role,async()=>{
 const provider=mockProvider();let host=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});let db:Database|undefined;
 const invoke=async(origin:string,request:any,tool='ultracode_control')=>{const r:any=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin,request,tool}});if(r.output.error)throw Error(r.output.error);return r.output.text;};
 try{
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  provider.setResponses(['{"ok":true}'],true);
  await invoke(origin.id,{source:'const first=await agent("Return JSON",{label:"Settled",agentType:"reader"});const second=await agent("Return JSON",{label:"Interrupted",agentType:"'+role+'"});return {first,second};'},'ultracode_run');
  for(let i=0;i<250&&provider.requests<2;i++)await Bun.sleep(30);expect(provider.requests).toBe(2);
  const sessions=unwrap(await host.request('GET','/api/session'));const child=sessions.find((s:any)=>s.metadata?.ultracode?.ordinal===2);expect(child).toBeDefined();
  const root=host.root;await host.crash();const parent=join(root,'ultracode-control'),path=join(parent,(await readdir(parent))[0],'journal.sqlite');db=new Database(path);
  const call=db.query('SELECT * FROM host_calls WHERE session_id=?').get(child.id) as any;const first=db.query('SELECT * FROM host_calls WHERE run_id=? AND ordinal=1').get(call.run_id) as any;expect(first.blob).toBeTruthy();
  const repair={attemptId:call.attempt_id,round:1,id:'msg_'+crypto.randomUUID().replaceAll('-',''),text:'Return only valid JSON matching the requested schema. Validation error: unexpected property milestoneCount'};
  // Seed only the crashed disposable journal at the durable-before-native-admission boundary.
  db.transaction(()=>{const run=db!.query('SELECT seq,generation FROM runs WHERE id=?').get(call.run_id) as any;db!.query('INSERT INTO run_events VALUES(?,?,?,?,?,?)').run(call.run_id,run.seq+1,run.generation,call.owner_epoch,'OutputRepairRequested',JSON.stringify(repair));db!.query('UPDATE runs SET seq=seq+1 WHERE id=?').run(call.run_id);})();db.close();db=undefined;
  provider.release();host=await PrivateHost.start({root,plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
  let status='';for(let i=0;i<300;i++){status=await invoke(origin.id,{action:'status',id:call.run_id});if(/State: (succeeded|failed|needs_attention)/.test(status))break;await Bun.sleep(30);}expect(status).toContain('State: succeeded');
  const final=unwrap(await host.request('GET','/api/session'));expect(final.filter((s:any)=>s.metadata?.ultracode?.ordinal===2)).toHaveLength(1);
  const history=unwrap(await host.request('GET','/api/session/'+child.id+'/context'));expect(history.filter((m:any)=>m.type==='user'&&m.id===repair.id)).toHaveLength(1);
  // Freeze the disposable journal before inspecting durable rows; terminal run
  // state does not imply that asynchronous digest/delivery writes have finished.
  await host.shutdown();
  db=new Database(path,{readonly:true});expect((db.query('SELECT blob FROM host_calls WHERE run_id=? AND ordinal=1').get(call.run_id) as any).blob).toBe(first.blob);
  const finalCall=db.query('SELECT session_id FROM host_calls WHERE run_id=? AND ordinal=2').get(call.run_id) as any;expect(finalCall.session_id===child.id).toBe(true);
 }finally{db?.close();await host.close();provider.close();}
},90000);
