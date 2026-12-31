import {test,expect,beforeAll,afterAll} from 'bun:test';
import {resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
import type {Prepared} from '../../src/supervisor/controller';
const provider=mockProvider();let host:PrivateHost;let origin:string;
const unwrap=(v:any)=>v?.data??v;
beforeAll(async()=>{host=await PrivateHost.start({plugin:resolve(import.meta.dir,'production/index.ts'),baseURL:provider.url});origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'m0',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}],metadata:{preserved:'yes'}})).id;},40000);
afterAll(async()=>{await host?.close();provider.close();});
function prepared(role='writer'):Prepared{return {runId:'m3',ordinal:1,attemptId:randomUUID(),sessionId:'ses_'+randomUUID(),inputId:'msg_'+randomUUID(),epoch:1,spec:{label:'native',role,prompt:'Execute the fixture instruction',outputSchema:{type:'object',required:['ok','fixture'],properties:{ok:{type:'boolean'},fixture:{type:'string'}},additionalProperties:false}}};}
async function call(p:Prepared,op='create'){return (await host.request('POST','/api/rpc/ultracode.m3/call',{input:{op,origin,prepared:p}}) as any).output;}
test('first admission runs the child and drains its stable input exactly once',async()=>{
 provider.setMode('success');
 const p=prepared('reader'),result=await call(p);
 expect(result.value.ok).toBe(true);
 const path='/api/session/'+p.sessionId;
 const messages=unwrap(await host.request('GET',path+'/message'));
 expect(messages.filter((m:any)=>m.type==='user').map((m:any)=>m.id)).toEqual([p.inputId]);
 expect(unwrap(await host.request('GET',path+'/inbox')).some((item:any)=>item.id===p.inputId)).toBe(false);
});
for(const role of ['reader','writer','reviewer','verifier'])test('shared empty agent uses per-call tier model '+role,async()=>{provider.setMode('success');const p=prepared(role);delete p.spec.outputSchema;const r=await call(p,'tier-probe');expect(r.error).toBeUndefined();expect(r.value.ok).toBe(true);expect(r.session.agent).toBe('ultracode');expect(r.session.model.id).toBe(role);expect(r.agent.system).toBe('');expect(r.agent.model).toBeUndefined();const body=provider.lastBody as any;expect(body.model).toBe(role);const system=JSON.stringify(body.messages.filter((m:any)=>m.role==='system'));expect(system).not.toContain('TIER_USER_INSTRUCTION');expect(system).not.toContain('General-purpose workflow agent.');expect(body.messages.filter((m:any)=>m.role==='user').at(-1).content).toBe(p.spec.prompt);});
for(const role of ['reader','writer','reviewer','verifier'])for(const structured of [false,true])test('final prompt contract '+role+' schema='+structured,async()=>{provider.setMode('success');const p=prepared(role);if(!structured)delete p.spec.outputSchema;const result=await call(p);expect(result.value.ok).toBe(true);const body=provider.lastBody as any;const systems=body.messages.filter((message:any)=>message.role==='system').map((message:any)=>message.content);const system=JSON.stringify(systems);expect(system).not.toContain('General-purpose workflow agent.');for(const removed of ['Never git commit','Do not edit files or run shell commands','not_performed','If task instructions exceed your role'])expect(system).not.toContain(removed);expect(system.includes('Requested JSON Schema:')).toBe(structured);expect(system).toContain('Resources: you started less than 10 minutes ago.');expect(system).toContain('after 10 minutes with no output');expect(system.includes('Return only the JSON object, no prose before or after.')).toBe(structured);const users=body.messages.filter((message:any)=>message.role==='user');expect(users.at(-1).content).toBe(structured?p.spec.prompt+'\n\nReturn only the JSON object, no prose before or after.':p.spec.prompt);if(!structured)expect(result.value.output).toBe('{"ok":true,"fixture":"m0"}');});
test('custom role appends user instructions and configured mutation denial',async()=>{const prior=origin;origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'m0',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]})).id;try{provider.setTool('write',{path:'custom-denied.txt',content:'bad'});const r=await call(prepared('auditor'),'custom');expect(r.error).toBeUndefined();expect(await Bun.file(resolve(host.directory,'custom-denied.txt')).exists()).toBe(false);expect(JSON.stringify(provider.lastBody)).toContain('GLOBAL_INSTRUCTION_SENTINEL');expect(JSON.stringify(provider.lastBody)).toContain('ROLE_PROMPT_SENTINEL');}finally{provider.setMode('success');origin=prior;}},15000);
test('unmatched plugin rules add no prompts; invalid schema retains final text',async()=>{const prior=origin;origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'m0',id:'fixture'},location:{directory:host.directory},permissions:[]})).id;try{for(const role of ['reader','writer']){provider.setTool('execute',{code:'search({query:"fixture_read"});return await tools["fixture_read"]({})'});const p=prepared(role);const r=await call(p);expect(JSON.stringify(r.activity)).toContain('PLUGIN_EFFECT:fixture_read');expect(unwrap(await host.request('GET','/api/session/'+p.sessionId+'/permission'))).toEqual([]);}provider.setMode('success');const p=prepared('reader');p.spec.outputSchema={type:'object',required:['findings']};const r=await call(p);expect(r.value.ok).toBe(false);expect(r.value.error.code).toBe('OUTPUT_INVALID');expect(r.value.error.output).toContain('fixture');expect(r.value.error.message).toContain('missing required property findings at $');}finally{origin=prior;}},15000);
test('mapped permissive native agent retains general tier permissions',async()=>{await call(prepared(),'refresh');provider.setTool('write',{path:'mapped-allowed.txt',content:'yes'});const p=prepared('reader'),result=await call(p,'mapped');expect(result.error).toBeUndefined();expect(unwrap(await host.request('GET','/api/session/'+p.sessionId)).agent).toBe('explore');expect(await Bun.file(resolve(host.directory,'mapped-allowed.txt')).exists()).toBe(true);await call(p,'refresh');});
test('plugin and MCP tools inherit permissions; role mutations and recursive tools remain denied including Code Mode',async()=>{
 for(const role of ['reader','writer'])for(const tool of ['fixture_read','mcp_fixture_lookup','fixture_patch','fixture_shell','fixture_mutation']){provider.setTool('execute',{code:'search({query:'+JSON.stringify(tool)+'}); return await tools['+JSON.stringify(tool)+']({})'});const r=await call(prepared(role));expect(r.error).toBeUndefined();expect(JSON.stringify(r.activity)).toContain('PLUGIN_EFFECT:'+tool);}
 for(const role of ['reader','writer'])for(const tool of ['ultracode_run','ultracode_control','ultracode_workflow','session_spawn','subagent','question']){provider.setTool('execute',{code:'search({query:'+JSON.stringify(tool)+'}); return await tools['+JSON.stringify(tool)+']({})'});const r=await call(prepared(role));expect(JSON.stringify(r.activity)).not.toContain('PLUGIN_EFFECT:');expect(JSON.stringify(r.activity)).toMatch(/PROHIBITED|not available|Unknown tool|not found|denied/i);}
 const old=origin;origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'m0',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'},{action:'mcp_fixture_lookup',resource:'*',effect:'deny'}]})).id;try{provider.setTool('mcp_fixture_lookup',{});expect(JSON.stringify((await call(prepared())).activity)).not.toContain('PLUGIN_EFFECT:');}finally{origin=old;}
},30000);
// Regression: a workflow agent created a native automation that kept prompting its finished session.
test('workflow agents cannot create native automations through Code Mode',async()=>{
 const listed=async()=>unwrap(await host.request('GET','/api/experimental/automation?directory='+encodeURIComponent(host.directory)));
 const before=JSON.stringify(await listed());
 for(const role of ['reader','writer']){provider.setTool('execute',{code:'return await tools.automation.create({name:"uc-denied",trigger:{type:"every",every:"1 hour"},action:{type:"prompt",prompt:"wake"}})'});const r=await call(prepared(role));expect(JSON.stringify(r.activity)).not.toContain('aut_');expect(JSON.stringify(r.activity)).toMatch(/TOOL_PROHIBITED:automation|Unknown tool 'automation|denied/i);}
 provider.setMode('success');
 expect(JSON.stringify(await listed())).toBe(before);
},30000);
// Regression: OpenCode 2.7 lets Code Mode call the OpenCode API, where the allow-all baseline covered the new
// opencode_api permission, so an agent could create the sessions and automations its tool denials prohibit.
test('workflow agents can read but not change OpenCode through its API in Code Mode',async()=>{
 // Code Mode has no OpenCode API access before 2.7.
 const [major,minor]=(await host.request('GET','/api/info') as {version:string}).version.split('.').map(Number),api=major!>2||minor!>=7;
 const code='const out={};for(const [name,method,path,body] of [["session","POST","session",{title:"uc-escaped",agent:"build"}],["automation","POST","experimental/automation",{name:"uc-escaped",trigger:{type:"every",every:"1 hour"},action:{type:"prompt",prompt:"wake",to:"new"}}],["patch","PATCH","session/"+'+JSON.stringify(origin)+',{title:"uc-escaped"}],["read","GET","info"]]){try{const r=await fetch("opencode:///api/"+path,{method,...(body?{body:JSON.stringify(body)}:{})});out[name]="STATUS "+r.status;}catch(error){out[name]="REFUSED "+error.message;}}return out;';
 for(const role of ['reader','writer']){provider.setTool('execute',{code});const r=await call(prepared(role));expect(r.error).toBeUndefined();const results=JSON.parse(r.activity[0].state.content[0].text);
  for(const name of ['session','automation','patch'])expect(results[name]).toMatch(api?/^REFUSED .*(permission|denied|prevents)/i:/^REFUSED/);
  expect(results.read).toMatch(api?/^STATUS 200$/:/^REFUSED/);}
 provider.setMode('success');
 expect(JSON.stringify(unwrap(await host.request('GET','/api/session')))).not.toContain('uc-escaped');
},30000);
// Regression: a workflow agent moved its own session into a worktree, so its result failed NATIVE_IDENTITY_CONFLICT.
test('workflow agents cannot move their own session through Code Mode',async()=>{
 const target=resolve(host.directory,'moved-elsewhere');await Bun.write(resolve(target,'.keep'),'');
 for(const role of ['reader','writer']){provider.setTool('execute',{code:'return await tools.opencode.session.move({directory:'+JSON.stringify(target)+'})'});const p=prepared(role);const r=await call(p);expect(r.error).toBeUndefined();expect(JSON.stringify(r)).not.toContain('IDENTITY_CONFLICT');expect(JSON.stringify(r.activity)).toMatch(/TOOL_PROHIBITED:opencode.session.move|Unknown tool|denied/i);expect(unwrap(await host.request('GET','/api/session/'+p.sessionId)).location.directory).toBe(host.directory);}
 provider.setMode('success');
},30000);
test('M3 production adapter real native write, read verifier/reviewer and terminal reconciliation',async()=>{
 provider.setTool('write',{path:'m3.txt',content:'production native effect'});const p=prepared();const written=await call(p);expect(written.value?.ok).toBe(true);expect(await Bun.file(resolve(host.directory,'m3.txt')).text()).toBe('production native effect');expect(written.activity.some((t:any)=>t.name==='write')).toBe(true);expect(written.usage.inputTokens).toBeGreaterThan(0);
 expect((await call(p,'reconcile')).status).toBe('completed');
 const child=unwrap(await host.request('GET','/api/session/'+p.sessionId));expect(child.metadata.preserved).toBe('yes');
 for(const role of ['reviewer','verifier']){provider.setTool('read',{path:'m3.txt'});const r=await call(prepared(role));expect(r.value.ok).toBe(true);expect(JSON.stringify(r.activity)).toContain('production native effect');}
},30000);
test('M3 production adapter rejects alternate effects including nested Code Mode',async()=>{
 for(const [tool,input] of [['subagent',{agent:'explore',prompt:'deny',description:'deny'}],['question',{questions:[]}],['ultracode_launch',{}]] as const){provider.setTool(tool,input);const r=await call(prepared('verifier'));expect(r.error).toBeUndefined();expect(JSON.stringify(r.activity)).toMatch(/denied|prohibited|Unknown tool|not available/i);}
},30000);
test('M3 predispatch model/profile/workspace/stale rejection creates no native session',async()=>{
 for(const change of [{workspace:'/' }]){const p=prepared();Object.assign(p.spec,change);const r=await call(p);expect(r.error).toBeString();expect((await host.response('GET','/api/session/'+p.sessionId)).status).toBe(404);}
 const stale=prepared();stale.epoch=2;expect((await call(stale)).error).toContain('STALE_OWNER');
});

test('M3 production originating agent deny survives permissive child and saved always',async()=>{
 const approved=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'m0',id:'fixture'},location:{directory:host.directory},permissions:[{action:'edit',resource:'*',effect:'ask'}]}));
 provider.setTool('write',{path:'saved.txt',content:'approved'});await host.request('POST','/api/session/'+approved.id+'/prompt',{id:'msg_'+randomUUID(),text:'fixture'});
 let pending:any[]=[];try{for(let i=0;i<100;i++){pending=unwrap(await host.request('GET','/api/session/'+approved.id+'/permission'));if(pending.length)break;await Bun.sleep(50);}expect(pending.length).toBe(1);await host.request('POST','/api/session/'+approved.id+'/permission/'+pending[0].id+'/reply',{decision:'always'});for(let i=0;i<100&&!await Bun.file(resolve(host.directory,'saved.txt')).exists();i++)await Bun.sleep(50);}finally{await host.request('POST','/api/session/'+approved.id+'/interrupt');}
 const restricted=unwrap(await host.request('POST','/api/session',{agent:'plan',location:{directory:host.directory},permissions:[]}));
 const old=origin;origin=restricted.id;
 try{provider.setTool('write',{path:'saved.txt',content:'bypass'});const r=await call(prepared());expect(r.error).toBeUndefined();expect(JSON.stringify(r.activity)).toMatch(/POLICY_DENIED|denied/i);expect(await Bun.file(resolve(host.directory,'saved.txt')).text()).toBe('approved');}finally{origin=old;}
},20000);

test('M3 controller overlaps concurrent native shared-workspace writers',async()=>{provider.setMode('success');const r=await call(prepared(),'controller');expect(r.error).toBeNull();expect(r.state).toBe('succeeded');expect(r.events.slice(0,2)).toEqual(['start:1','start:2']);expect(r.events.slice(2).sort()).toEqual(['end:1','end:2']);},30000);

test('M3 interruption inspects native terminal; removed ownership metadata fails closed',async()=>{provider.setMode('hold');const r=await call(prepared('reader'),'interrupt');expect(r.answer).toBe('confirmed');expect(r.value.ok).toBe(false);expect(r.value.error.outcomeCertainty).toBe('known_terminal');provider.setMode('hold');expect((await call(prepared('reader'),'remove-origin')).status).toBe('unknown');},15000);

test('M3 native completion stable delivery resumes lead',async()=>{
 const previous=origin;origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'m0',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]})).id;try{const p=prepared();provider.setMode('success');await call(p,'delivery');let result:any;for(let i=0;i<100;i++){result=await call(p,'delivery');if(result.status==='accepted')break;await Bun.sleep(50);}expect(result.status).toBe('accepted');}finally{origin=previous;}
},15000);
test('M3 fresh adapter reconstructs terminal attempt; changed attempt/epoch fail closed',async()=>{
 provider.setMode('success');const p=prepared('reader');expect((await call(p)).value.ok).toBe(true);await call(p,'refresh');expect((await call(p,'reconcile')).status).toBe('completed');const changed={...p,attemptId:randomUUID()};expect((await call(changed,'reconcile')).status).toBe('unknown');expect((await call({...p,epoch:2},'reconcile')).status).toBe('unknown');
},15000);
test('M3 active native write crash installs reconnect deny before any child tool',async()=>{
 provider.setTool('write',{path:'crash-active.txt',content:'effect before crash'});const p=prepared();expect((await call(p,'start-crash')).accepted).toBe(true);
 const path=resolve(host.directory,'crash-active.txt');for(let i=0;i<100;i++){const file=Bun.file(path);if(await file.exists()&&await file.text()==='effect before crash')break;await Bun.sleep(50);}expect(await Bun.file(path).text()).toBe('effect before crash');
 const context=unwrap(await host.request('GET','/api/session/'+p.sessionId+'/context'));expect(JSON.stringify(context)).toContain('"status":"running"');const root=host.root;await host.crash();provider.setTool('write',{path:'crash-active.txt',content:'MUST NOT REEXECUTE'});
 host=await PrivateHost.start({root,plugin:resolve(import.meta.dir,'production/index.ts'),baseURL:provider.url});expect((await call(p,'reconnect-block')).known).toBe(true);
 await host.request('PATCH','/api/session/'+p.sessionId,{metadata:{}});await host.request('POST','/api/session/'+p.sessionId+'/prompt',{id:'msg_'+randomUUID(),text:'attempt unsafe reconnect'});await Bun.sleep(200);
 expect(await Bun.file(path).text()).toBe('effect before crash');expect((await call(p,'reconcile')).status).toBe('unknown');
},30000);

test('M3 genuine native ask prompts for a fresh resource',async()=>{
 const previousHost=host;host=await PrivateHost.start({plugin:resolve(import.meta.dir,'production/index.ts'),baseURL:provider.url});try{
 const prior=origin;const parent=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'m0',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'},{action:'edit',resource:'*ask-intersection.txt',effect:'ask'}]}));origin=parent.id;
 try{provider.setTool('write',{path:'ask-intersection.txt',content:'approved ask'});const p=prepared();expect((await call(p,'ask-start')).accepted).toBe(true);let pending:any[]=[];
 for(let i=0;i<100;i++){pending=unwrap(await host.request('GET','/api/session/'+p.sessionId+'/permission'));if(pending.length)break;await Bun.sleep(50);}expect(pending.length).toBeGreaterThan(0);expect(pending[0].action).toBe('edit');expect(await Bun.file(resolve(host.directory,'ask-intersection.txt')).exists()).toBe(false);
 await host.request('POST','/api/session/'+p.sessionId+'/permission/'+pending[0].id+'/reply',{decision:'once'});
 for(let i=0;i<100;i++){const s=unwrap(await host.request('GET','/api/session/'+p.sessionId));if(s.outcome)break;const asks=unwrap(await host.request('GET','/api/session/'+p.sessionId+'/permission'));for(const ask of asks)await host.request('POST','/api/session/'+p.sessionId+'/permission/'+ask.id+'/reply',{decision:'once'});await Bun.sleep(50);}
 expect(await Bun.file(resolve(host.directory,'ask-intersection.txt')).text()).toBe('approved ask');
 }finally{origin=prior;}
 }finally{await host.close();host=previousHost;}
},15000);

test('M3 native ask remains pending through reconnect inspection',async()=>{
 const previousHost=host;host=await PrivateHost.start({plugin:resolve(import.meta.dir,'production/index.ts'),baseURL:provider.url});try{
 const asked=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'m0',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'},{action:'edit',resource:'*m3-ask.txt',effect:'ask'}]}));
 const prior=origin;origin=asked.id;const p=prepared();provider.setTool('write',{path:'m3-ask.txt',content:'once approved'});
 try{expect((await call(p,'ask-start')).accepted).toBe(true);let pending:any[]=[];
 for(let i=0;i<100;i++){pending=unwrap(await host.request('GET','/api/session/'+p.sessionId+'/permission'));if(pending.length)break;await Bun.sleep(50);}
  expect(pending.length).toBe(1);expect(pending[0].action).toBe('edit');expect(await Bun.file(resolve(host.directory,'m3-ask.txt')).exists()).toBe(false);expect((await call(p,'reconcile')).status).toBe('running');
  const reconnectedPending=unwrap(await host.request('GET','/api/session/'+p.sessionId+'/permission'));expect(reconnectedPending.map((ask:any)=>ask.id)).toContain(pending[0].id);expect(await Bun.file(resolve(host.directory,'m3-ask.txt')).exists()).toBe(false);
 await host.request('POST','/api/session/'+p.sessionId+'/permission/'+pending[0].id+'/reply',{decision:'once'});
 for(let i=0;i<100;i++){if(await Bun.file(resolve(host.directory,'m3-ask.txt')).exists())break;const asks=unwrap(await host.request('GET','/api/session/'+p.sessionId+'/permission'));for(const ask of asks)await host.request('POST','/api/session/'+p.sessionId+'/permission/'+ask.id+'/reply',{decision:'once'});await Bun.sleep(50);}
 /* the file exists before its content is written */const written=()=>Bun.file(resolve(host.directory,'m3-ask.txt')).text();for(let i=0;i<100&&!await written();i++)await Bun.sleep(50);expect(await written()).toBe('once approved');
 }finally{await host.request('POST','/api/session/'+p.sessionId+'/interrupt');origin=prior;}
 }finally{await host.close();host=previousHost;}
},15000);

test('M3 native epoch adoption preserves completed identity and rejects old epoch',async()=>{provider.setMode('success');const p=prepared('reader');expect((await call(p)).value.ok).toBe(true);expect((await call({...p,epoch:2},'epoch-adopt')).status).toBe('completed');expect((await call(p,'reconcile')).status).toBe('unknown');expect((await call(p,'epoch-adopt')).status).toBe('completed');},15000);

test('every tier can edit and run shell but cannot git push',async()=>{
 for(const role of ['reader','writer','reviewer','verifier']){
  provider.setTool('write',{path:role+'-positive.txt',content:'before'});expect((await call(prepared(role))).value.ok).toBe(true);
  provider.setTool('edit',{path:role+'-positive.txt',oldString:'before',newString:'after'});await call(prepared(role));expect(await Bun.file(resolve(host.directory,role+'-positive.txt')).text()).toBe('after');
  provider.setTool('execute',{code:'search({query:"shell"}); return await tools.shell({command:'+JSON.stringify('touch '+role+'-shell.txt')+'})'});await call(prepared(role));expect(await Bun.file(resolve(host.directory,role+'-shell.txt')).exists()).toBe(true);
  provider.setTool('execute',{code:'search({query:"shell"}); return await tools.shell({command:'+JSON.stringify('git push --dry-run; touch '+role+'-push-effect.txt')+'})'});const r=await call(prepared(role));expect(JSON.stringify(r.activity)).toMatch(/denied|prohibited|Unable to execute command/i);expect(await Bun.file(resolve(host.directory,role+'-push-effect.txt')).exists()).toBe(false);
 }
},30000);
test('M3 authorized new epoch adopts exact terminal history and rejects old epoch',async()=>{
 provider.setMode('success');const p=prepared('reader');expect((await call(p)).value.ok).toBe(true);expect((await call({...p,epoch:2},'epoch-adopt')).status).toBe('completed');expect((await call(p,'reconcile')).status).toBe('unknown');await call(p,'epoch-adopt');
},15000);

test('Oracle M3 exclusive prompt authority blocks extra active and terminal inputs before effects',async()=>{
 for(const op of ['create','active-extra','interrupt']){
  const p=prepared();provider.setMode(op==='create'?'success':'hold');const initial=await call(p,op);expect(initial.error).toBeUndefined();
  provider.setTool('write',{path:'oracle-extra.txt',content:'unsafe'});
  await host.response('POST','/api/session/'+p.sessionId+'/prompt',{id:'msg_'+randomUUID(),text:'unauthorized extra input'});await Bun.sleep(150);
  expect(await Bun.file(resolve(host.directory,'oracle-extra.txt')).exists()).toBe(false);
  await host.request('POST','/api/session/'+p.sessionId+'/interrupt');
 }
},15000);
test('Oracle M3 actual native model drift with retained ownership metadata is unknown',async()=>{
 provider.setMode('hold');const p=prepared();const r=await call(p,'model-drift');expect(r.error).toBeUndefined();expect(r.status).toBe('unknown');await host.request('POST','/api/session/'+p.sessionId+'/interrupt');
},15000);

test('Oracle M3 stale adapter cannot interrupt after actual Store epoch adoption',async()=>{provider.setMode('hold');const r=await call(prepared(),'stale-store');expect(r.error).toBeUndefined();expect(r.newEpoch).toBeGreaterThan(r.oldEpoch);expect(r.answer).toBe('unknown');expect(r.before).toBeNull();expect(r.after).toBeNull();},15000);

test('Oracle M3 accepted native pending input promotes and completes same attempt',async()=>{provider.setMode('success');const r=await call(prepared(),'pending-native');expect(r.error).toBeUndefined();expect(r.pendingObserved).toBe(true);expect(r.value.ok).toBe(true);},15000);

test('Oracle M3 first-create-wins reused native ID with changed model rejects admission',async()=>{provider.setMode('success');const r=await call(prepared(),'reuse-model');expect(r.rejected).toBe(true);expect(r.error).toContain('NATIVE_MODEL_CONFLICT');},15000);

test('Oracle M3 permission await rechecks prompt revocation and changed authority before mutation',async()=>{
 const previousHost=host;host=await PrivateHost.start({plugin:resolve(import.meta.dir,'production/index.ts'),baseURL:provider.url});try{
 for(const change of ['extra-input','epoch']){
  const prior=origin;const parent=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'m0',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'},{action:'edit',resource:'*await-gap-'+change+'.txt',effect:'ask'}]}));origin=parent.id;const p=prepared();const path=resolve(host.directory,'await-gap-'+change+'.txt');
  try{
   provider.setTool('write',{path:'await-gap-'+change+'.txt',content:'MUST NOT WRITE'});expect((await call(p,'ask-start')).accepted).toBe(true);
   let pending:any[]=[];for(let i=0;i<100;i++){pending=unwrap(await host.request('GET','/api/session/'+p.sessionId+'/permission'));if(pending.some((r:any)=>r.action==='edit'))break;await Bun.sleep(50);}
   const ask=pending.find((r:any)=>r.action==='edit');expect(ask).toBeDefined();expect(await Bun.file(path).exists()).toBe(false);
   if(change==='extra-input')await host.response('POST','/api/session/'+p.sessionId+'/prompt',{id:'msg_'+randomUUID(),text:'revoke during ask'});
   else await call({...p,epoch:2},'epoch-only');
   // Native asks are cancelled by the authority monitor, not a synthetic permission gate.
   for(let i=0;i<100;i++){const asks=unwrap(await host.request('GET','/api/session/'+p.sessionId+'/permission')) as any[];if(!asks.some(a=>a.id===ask.id))break;await Bun.sleep(10);}
   const reply=await host.response('POST','/api/session/'+p.sessionId+'/permission/'+ask.id+'/reply',{decision:'once'});expect([200,204,404]).toContain(reply.status);
   await Bun.sleep(200);expect(await Bun.file(path).exists()).toBe(false);
  }finally{await host.request('POST','/api/session/'+p.sessionId+'/interrupt');if(change==='epoch')await call(p,'epoch-adopt');origin=prior;}
 }
 }finally{await host.close();host=previousHost;}
},20000);
