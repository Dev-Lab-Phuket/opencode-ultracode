import {test,expect} from 'bun:test';import {execFileSync} from 'node:child_process';import {mkdtemp,mkdir,writeFile,readFile,rm,symlink} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';import {PrivateHost} from '../../src/host/private-host';import {mockProvider} from '../host/mock-provider';
import {isUnit} from '../host/sessions';
const root=resolve(import.meta.dir,'../..');
test('packed artifact relocation offline dependencies native plugin load and safe uninstall',async()=>{
 const temp=await mkdtemp(join(tmpdir(),'uc-packed-'));const provider=mockProvider();let host:PrivateHost|undefined;
 try{
  execFileSync('bun',['scripts/release.ts'],{cwd:root});
  const tar=join(temp,'preview.tgz');execFileSync('bun',['pm','pack','--filename',tar,'--ignore-scripts'],{cwd:root});
  const install=join(temp,'installed');await mkdir(install);execFileSync('tar',['-xzf',tar,'-C',install]);const packed=join(install,'package');
  // Offline clean install from the local package-manager cache and frozen lock.
  const lock=await readFile(join(packed,'vendor/dependencies.lock'));expect(lock.equals(await readFile(join(root,'bun.lock')))).toBe(true);await writeFile(join(packed,'bun.lock'),lock);
  execFileSync('bun',['install','--frozen-lockfile','--offline','--ignore-scripts'],{cwd:packed});
  execFileSync('bun',['scripts/install.ts'],{cwd:packed});
  expect((await readFile(join(packed,'dist/native-worker'))).equals(await readFile(join(root,'dist/native-worker')))).toBe(true);
  await writeFile(join(packed,'prebuilt-smoke.ts'),"import {run} from './src/runtime/runner';import {FakeAdapter} from './src/runtime/fake-adapter';const r=await run('return 23;',new FakeAdapter(),{runId:'packed-prebuilt'});if(r.state!=='succeeded'||r.value!==23||r.stderr)throw Error('PREBUILT_EXECUTION_FAILED');");execFileSync('bun',['prebuilt-smoke.ts'],{cwd:packed});
  const manifest=join(packed,'dist/native-worker.json'),original=await readFile(manifest,'utf8');await writeFile(manifest,'{}');expect(()=>execFileSync('bun',['scripts/install.ts'],{cwd:packed,stdio:'pipe'})).toThrow();await writeFile(manifest,original);
  const metadata=JSON.parse(await readFile(join(packed,'package.json'),'utf8'));expect(metadata.exports['.']).toBe('./dist/server/server.js');expect(await Bun.file(join(packed,'dist/server/server.js')).exists()).toBe(true);expect(metadata.license).toBe('MIT');expect(metadata.private).toBeUndefined();expect(await readFile(join(packed,'LICENSE'),'utf8')).toContain('Permission is hereby granted, free of charge');
  for(const asset of ['skills/ultracode/SKILL.md','skills/ultracode/references/patterns.md','skills/ultracode/references/proportionate-code.md','workflows/catalog/LICENSE','workflows/catalog/api-migration.js','workflows/catalog/feature-factory.js','vendor/quickjs-ng.tar','dist/native-worker','dist/publication.dylib'])expect(await Bun.file(join(packed,asset)).exists()).toBe(true);
  const fixture=join(temp,'plugin');await mkdir(fixture);
  await writeFile(join(fixture,'package.json'),JSON.stringify({name:'packed-host-fixture',type:'module',exports:'./index.ts'}));
  await writeFile(join(fixture,'opencode.json'),JSON.stringify({plugins:[{package:'./',options:{baseURL:'{env:M0_BASE_URL}'}},{package:packed,options:{dataDirectory:'{env:HOME}/private',inheritOriginPermissions:true}}]}));
  const helper=await readFile(join(root,'test/host/control-plugin.ts'),'utf8');
  const setup='let cleanup=await setupServer(serverContext);';expect(helper).toContain(setup);const relocated=helper.replace("import {setupServer,PLUGIN_ID} from '../../src/server';", "import {setupServer} from "+JSON.stringify(join(packed,'src/server.ts'))+";const PLUGIN_ID='ultracode.release.fixture';").replace("from '../../src/host/compatibility'",'from '+JSON.stringify(join(packed,'src/host/compatibility.ts'))).replace(setup,'let cleanup=async()=>{};');expect(relocated).not.toContain("from '../../src/");await writeFile(join(fixture,'index.ts'),relocated);
  let probe=await readFile(join(root,'test/host/inspection-probe.ts'),'utf8');
  for(const module of ['control/service','control/inspection','contracts/json'])probe=probe.replaceAll("from '../../src/"+module+"'",'from '+JSON.stringify(join(packed,'src',module+'.ts')));
  expect(probe).not.toContain('../../src/');await writeFile(join(fixture,'inspection-probe.ts'),probe);
  await mkdir(join(fixture,'node_modules'));await mkdir(join(fixture,'node_modules','@opencode'));await symlink(join(packed,'node_modules','@opencode','plugin'),join(fixture,'node_modules','@opencode','plugin'),'dir');
  host=await PrivateHost.start({plugin:join(fixture,'index.ts'),baseURL:provider.url});
  const unwrap=(v:unknown)=>(v as {data?:unknown}).data??v;
  const invoke=async(origin:string,request:unknown,tool='ultracode_control')=>{const response=await host!.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin,request,tool}}) as {output:{text:string;error?:string}};if(response.output.error)throw Error(response.output.error);return response.output.text;};
  // Plugins finish setup independently (OpenCode >=2.3.0): the fixture RPC can answer before the packed plugin registers its tools.
  const toolsReady=(body:string)=>{try{const tools:string[]=JSON.parse(body).output?.tools??[];return ['ultracode_control','ultracode_run'].every(id=>tools.includes(id));}catch{return false;}};
  const readCatalog=async()=>{let response=await host!.response('POST','/api/rpc/ultracode.control.fixture/catalog',{input:{}});let body=await response.text();for(const deadline=Date.now()+10_000;response.ok&&!toolsReady(body)&&Date.now()<deadline;){await Bun.sleep(100);response=await host!.response('POST','/api/rpc/ultracode.control.fixture/catalog',{input:{}});body=await response.text();}return {catalog:response,catalogBody:body};};
  const {catalog,catalogBody}=await readCatalog();if(!catalog.ok)throw Error('Packed fixture catalog returned '+catalog.status+': '+catalogBody);expect(catalogBody).toContain('ultracode_control');
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'},{action:'edit',resource:'*',effect:'ask'}]})) as {id:string};
  provider.setTool('write',{path:'user-work.txt',content:'approved packed effect'});
   await invoke(origin.id,{source:'return await agent("write",{label:"packed",agentType:"writer"});'},'ultracode_run');const initial:any=await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}});const id=initial.output.runs[0].id;
  let child='',ask='';for(let i=0;i<100;i++){const sessions=unwrap(await host.request('GET','/api/session')) as {id:string;parentID?:string}[];child=sessions.find(isUnit)?.id??'';if(child){const asks=unwrap(await host.request('GET','/api/session/'+child+'/permission')) as {id:string}[];ask=asks[0]?.id??'';if(ask)break;}await Bun.sleep(20);}expect(ask).not.toBe('');expect(await Bun.file(join(host.directory,'user-work.txt')).exists()).toBe(false);
  for(let i=0;i<100;i++){const asks=unwrap(await host.request('GET','/api/session/'+child+'/permission')) as {id:string}[];for(const a of asks)await host.request('POST','/api/session/'+child+'/permission/'+a.id+'/reply',{decision:'once'});if((await invoke(origin.id,{action:'status',id})).includes('State: succeeded'))break;await Bun.sleep(30);}
  expect(await invoke(origin.id,{action:'status',id})).toContain('State: succeeded');
  const hostRoot=host.root;await host.crash();host=await PrivateHost.start({root:hostRoot,plugin:join(fixture,'index.ts'),baseURL:provider.url});expect(toolsReady((await readCatalog()).catalogBody)).toBe(true);expect(await invoke(origin.id,{action:'status',id})).toContain('State: succeeded');
  // Stop the exact private process before removing its installation; retain work.
  const workspace=host.directory;await host.crash();host=undefined;await rm(install,{recursive:true,force:true});expect(await readFile(join(workspace,'user-work.txt'),'utf8')).toBe('approved packed effect');await rm(hostRoot,{recursive:true,force:true});
 }finally{await host?.close();provider.close();await rm(temp,{recursive:true,force:true});}
},60000);
