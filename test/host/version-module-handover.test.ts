import {expect,test} from 'bun:test';
import {mkdtemp,mkdir,cp,symlink,rm,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
const unwrap=(value:any)=>value?.data??value;
// Two physical bundle URLs and package versions: unlike the age fixture, this exercises cross-module globals.
test('distinct plugin generations keep the original location usable after successor location disposal',async()=>{
 const stage=await mkdtemp(join(tmpdir(),'uc-version-modules-')),repo=resolve(import.meta.dir,'../..'),provider=mockProvider();let host:PrivateHost|undefined;
 try{
  const packages=[join(stage,'old'),join(stage,'new')];
  for(const [index,root] of packages.entries()){
   await mkdir(root);for(const path of ['src','dist','skills','workflows'])await cp(join(repo,path),join(root,path),{recursive:true});
   const metadata=JSON.parse(await readFile(join(repo,'package.json'),'utf8'));metadata.version='0.1.0-preview.'+(10000+index);await writeFile(join(root,'package.json'),JSON.stringify(metadata));
   await symlink(join(repo,'node_modules'),join(root,'node_modules'),'dir');
  }
  const fixture=join(stage,'fixture');await mkdir(fixture);await symlink(join(repo,'node_modules'),join(fixture,'node_modules'),'dir');
  await writeFile(join(fixture,'package.json'),JSON.stringify({name:'version-module-fixture',type:'module',exports:'./index.ts'}));
  await writeFile(join(fixture,'opencode.json'),JSON.stringify({plugins:[{package:'./',options:{baseURL:'{env:M0_BASE_URL}'}}]}));
  const original=await readFile(join(repo,'test/host/control-plugin.ts'),'utf8');
  const loader='const generation=ctx.location.directory.endsWith("/other")?1:0;const {setupServer}=await import('+JSON.stringify(packages.map(root=>join(root,'dist/server/server.js')))+'[generation]!);';
  const helper=original.replace("import {setupServer,PLUGIN_ID} from '../../src/server';","const PLUGIN_ID='ultracode.server';")
   .replace("from '../../src/host/compatibility'",'from '+JSON.stringify(join(repo,'src/host/compatibility.ts')))
   .replace('async setup(ctx){','async setup(ctx){'+loader)
   .replace('return ()=>cleanup();','let disposed=false;const close=async()=>{if(disposed)return;disposed=true;await cleanup();};await ctx.rpc.register({id:"ultracode.generation.fixture",methods:{info:{input:{type:"object"},output:{type:"object"}},dispose:{input:{type:"object"},output:{type:"object"}}},events:{}},{info:async()=>({generation}),dispose:async()=>{await close();return {disposed:true};}});return close;');
  expect(helper).not.toBe(original);await writeFile(join(fixture,'index.ts'),helper);
  let probe=await readFile(join(repo,'test/host/inspection-probe.ts'),'utf8');
  for(const module of ['control/service','control/inspection','contracts/json'])probe=probe.replaceAll("from '../../src/"+module+"'",'from '+JSON.stringify(join(repo,'src',module+'.ts')));
  await writeFile(join(fixture,'inspection-probe.ts'),probe);
  host=await PrivateHost.start({plugin:join(fixture,'index.ts'),baseURL:provider.url});const running=host;
  async function git(...args:string[]){const p=Bun.spawn(['git','-C',running.directory,...args],{stdout:'pipe',stderr:'pipe'});expect(await p.exited,await new Response(p.stderr).text()).toBe(0);}
  await git('init');await git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-m','fixture');
  const other=join(host.directory,'other');await git('worktree','add','-b','other',other);
  const location=(directory:string)=>'?location[directory]='+encodeURIComponent(directory);
  const rpc=async(directory:string,name:string,input:unknown={})=>(await running.request('POST','/api/rpc/'+name+location(directory),{input}) as any).output;
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  expect(await rpc(host.directory,'ultracode.generation.fixture/info')).toEqual({generation:0});
  const invoke=(request:unknown,tool='ultracode_run')=>rpc(running.directory,'ultracode.control.fixture/invoke',{origin:origin.id,tool,request});
  const view=()=>rpc(running.directory,'ultracode.view.v1/snapshot',{sessionID:origin.id});
  const finish=async(count:number)=>{let snapshot:any;for(let i=0;i<400;i++){snapshot=await view();if(snapshot.runs.length===count&&snapshot.runs.every((run:any)=>run.state==='succeeded'))return snapshot;await Bun.sleep(25);}throw Error('Runs did not finish: '+JSON.stringify(snapshot));};
  const source='return await agent("Return text",{label:"Read",agentType:"reader"});';
  expect((await invoke({source,title:'Before'})).text).toContain('Started workflow');await finish(1);
  expect(await rpc(other,'ultracode.generation.fixture/info')).toEqual({generation:1});
  const after=await invoke({source,title:'After upgrade'});expect(after.error,JSON.stringify(after)).toBeUndefined();expect(after.text).toContain('Started workflow');await finish(2);
  // Dispose the only new-generation registration. Old-generation locations must retain the current service.
  expect(await rpc(other,'ultracode.generation.fixture/dispose')).toEqual({disposed:true});
  expect((await invoke({source,title:'After successor disposal'})).text).toContain('Started workflow');const snapshot=await finish(3);
  const id=snapshot.runs.find((run:any)=>run.title==='After successor disposal')?.id??snapshot.runs[0].id;
  expect((await invoke({action:'dismiss',id},'ultracode_control')).error).toBeUndefined();
  expect((await invoke({action:'undismiss',id},'ultracode_control')).error).toBeUndefined();
  // Cleanup the surviving registration explicitly; the disposed generation must not be disposed twice.
  expect(await rpc(host.directory,'ultracode.generation.fixture/dispose')).toEqual({disposed:true});
 }finally{await host?.close();provider.close();await rm(stage,{recursive:true,force:true});}
},120000);
