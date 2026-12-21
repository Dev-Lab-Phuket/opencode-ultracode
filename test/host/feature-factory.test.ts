import {test,expect} from 'bun:test';import {resolve,join} from 'node:path';import {PrivateHost} from '../../src/host/private-host';import {mockProvider} from './mock-provider';
const unwrap=(v:any)=>v?.data??v;
test('installed host plans then builds only the approved feature row without permission prompts',async()=>{
 const provider=mockProvider();let host:PrivateHost|undefined;const abort=new AbortController();let stream:Promise<void>|undefined;
 try{
  const live=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});host=live;
  const git=(...args:string[])=>{const r=Bun.spawnSync(['git',...args],{cwd:live.directory});expect(r.exitCode,r.stderr.toString()).toBe(0);return r.stdout.toString().trim();};
  git('init','-q');git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','-qm','base','--allow-empty');
  const baseSha=git('rev-parse','HEAD'),path='fixture.txt',requirement='Write the approved greeting';
  const proposedPlan={baseSha,smallestPath:requirement,reuses:[],newModulesOrState:[],exclusions:['No formatting options; write one line'],
   acceptanceCriteria:[{requirement,specRef:'PRD §1'}],modules:[{name:'greeting',fileAreas:[path],isFoundation:false,notes:requirement}],estimate:{application:1,test:0,generated:0}};
  const check=(value:unknown)=>({text:JSON.stringify(value)});
  provider.setResponder(body=>{
   const prompt=JSON.stringify(body.messages.filter((m:any)=>m.role==='user'));
   if(prompt.includes('Backlog tickets are suggestions'))return check({proposedPlan,decisionsNeeded:[]});
   if(prompt.includes('Extract work items'))return check({items:[]});
   if(prompt.includes('Implement only the approved'))return {tool:{name:'write',input:{path,content:'hello\n'}},text:JSON.stringify({status:'done',summary:'Wrote greeting',decisionsNeeded:[]})};
   if(prompt.includes('Verification only'))return check({passed:git('ls-files','--others','--exclude-standard')===path,summary:'Verified greeting'});
   return check({});
  });
  const events:string[]=[];
  const response=await live.stream('/api/event',abort.signal);expect(response.ok).toBe(true);
  stream=(async()=>{const reader=response.body!.getReader(),decoder=new TextDecoder();let buffer='';
   for(;;){const {done,value}=await reader.read();if(done)return;buffer+=decoder.decode(value,{stream:true});
    const lines=buffer.split('\n');buffer=lines.pop()!;
    for(const line of lines)if(line.startsWith('data:'))events.push(JSON.parse(line.slice(5)).type);
   }
  })().catch(error=>{if(!abort.signal.aborted)throw error;});
  for(let i=0;i<100&&!events.includes('server.connected');i++)await Bun.sleep(30);
  expect(events).toContain('server.connected');
  const origin=unwrap(await live.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:live.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  const source=await Bun.file(resolve(import.meta.dir,'../../workflows/catalog/feature-factory.js')).text();
  async function launch(args:Record<string,unknown>,previous?:string){
   const launched:any=await live.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool:'ultracode_run',request:{source,title:'Approved feature',args}}});
   expect(launched.output.text,JSON.stringify(launched)).toContain('Started workflow');
   let result:any;
   for(let i=0;i<400;i++){const snapshot:any=await live.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}});
    result=snapshot.output.runs.find((r:any)=>r.id!==previous);if(['succeeded','failed','needs_attention'].includes(result?.state))break;await Bun.sleep(50);
   }
   expect(result?.state,JSON.stringify(result)).toBe('succeeded');return result;
  }
  const planned=await launch({prd:'Write the approved greeting.\nOnly one line.',sizeReceipt:false});
  expect(planned.result).toEqual({status:'needs_plan_decision',proposedPlan,decisionsNeeded:[]});
  expect(planned.agents.some((a:any)=>a.label.startsWith('build:')||a.label==='write-doc')).toBe(false);
  expect(await Bun.file(join(live.directory,path)).exists()).toBe(false);expect(git('status','--porcelain')).toBe('');
  const built=await launch({stage:'build',approvedPlan:planned.result.proposedPlan,review:'none',sizeReceipt:false},planned.id);
  expect(built.result).toMatchObject({status:'complete',modules:[{name:'greeting',status:'done'}]});
  expect(await Bun.file(join(live.directory,path)).text()).toBe('hello\n');
  expect(events.filter(type=>type==='permission.asked'||type==='permission.replied')).toEqual([]);
 }finally{abort.abort();try{await stream;}finally{await host?.close();provider.close();}}
},90000);
