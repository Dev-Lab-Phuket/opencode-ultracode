import {expect,test} from 'bun:test';
import {mkdtemp,mkdir,cp,symlink,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
import {isUnit} from './sessions';
const unwrap=(v:any)=>v?.data??v;
test('installed host resumes settled prefix on a different verified native build',async()=>{
 const stage=await mkdtemp(join(tmpdir(),'uc-upgrade-')),repo=resolve(import.meta.dir,'../..');
 const provider=mockProvider();let host:PrivateHost|undefined;
 try{
  // Isolated staging never replaces the worker used by other tests.
  for(const path of ['src','dist','package.json','workflows','skills'])await cp(join(repo,path),join(stage,path),{recursive:true});
  await mkdir(join(stage,'test/host'),{recursive:true});
  for(const path of ['control','control-plugin.ts','inspection-probe.ts'])await cp(join(repo,'test/host',path),join(stage,'test/host',path),{recursive:true});
  await symlink(join(repo,'node_modules'),join(stage,'node_modules'),'dir');
  const plugin=join(stage,'test/host/control/index.ts');
  host=await PrivateHost.start({plugin,baseURL:provider.url});
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  provider.holdWhen(body=>JSON.stringify(body.messages).includes('upgrade-pending'));
  const response:any=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool:'ultracode_run',request:{title:'Upgrade replay',source:'await agent("upgrade-settled",{label:"prefix",agentType:"reader"});return await agent("upgrade-pending",{label:"pending",agentType:"writer"});'}}});
  expect(response.output.error).toBeUndefined();
  for(let i=0;i<400&&provider.requests<2;i++)await Bun.sleep(25);expect(provider.requests).toBe(2);
  const before=unwrap(await host.request('GET','/api/session')).filter(isUnit);expect(before).toHaveLength(2);
  const root=host.root;await host.crash();
  const binary=join(stage,'dist/native-worker'),a=JSON.parse(await readFile(binary+'.json','utf8'));
  // Same semantics, different build path and linker UUID/debug provenance.
  const built=Bun.spawnSync(['bun','src/runtime/build-native.ts'],{cwd:stage,stdout:'pipe',stderr:'pipe',timeout:90000});
  expect(built.exitCode,built.stderr.toString()).toBe(0);const b=JSON.parse(await readFile(binary+'.json','utf8'));expect(b.binary).not.toBe(a.binary);expect(b.source).toBe(a.source);expect(b.bootstrap).toBe(a.bootstrap);
  provider.release();host=await PrivateHost.start({root,plugin,baseURL:provider.url});
  let view:any;for(let i=0;i<400;i++){view=(await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}}) as any).output;if(['succeeded','failed','needs_attention'].includes(view.runs[0]?.state))break;await Bun.sleep(25);}
  expect(view.runs[0].state,JSON.stringify(view)).toBe('succeeded');
  const after=unwrap(await host.request('GET','/api/session')).filter(isUnit);expect(after.map((s:any)=>s.id).sort()).toEqual(before.map((s:any)=>s.id).sort());
  expect(provider.requests).toBe(3);
 }finally{await host?.close();provider.close();await rm(stage,{recursive:true,force:true});}
},180000);
