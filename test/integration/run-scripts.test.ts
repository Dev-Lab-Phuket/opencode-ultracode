import {beforeAll,test,expect} from 'bun:test';
import {mkdtemp,readFile,writeFile,symlink,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {Store} from '../../src/storage/store';import {Controller,type DurableAdapter} from '../../src/supervisor/controller';import {buildNative} from '../../scripts/test-native';import {readRunScript,runScriptsOption,runScriptsDirectory} from '../../src/library/run-scripts';
beforeAll(buildNative,60000);
test('script persistence, journal authority, and edited longest unchanged agent prefix',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-script-')),store=await Store.open(root,join(root,'data'));store.acquire();const created:string[]=[];
 const adapter:DurableAdapter={async create(p){created.push(p.spec.prompt);return {result:Promise.resolve({ok:true,output:p.spec.prompt,usage:null}),async interrupt(){return 'confirmed';}};},async reconcile(){return {status:'unknown'};}};
 try{const c=new Controller(store,adapter),source=(middle:string)=>'const a=await agent("a",{label:"a",agentType:"reader"});const b=await agent("'+middle+'",{label:"b",agentType:"reader"});return await agent("c",{label:"c",agentType:"reader"});';const input=(source:string)=>({source,args:null,workspace:root,origin:'origin',policy:{},models:{reader:'fake'},baseline:{revision:'test'}});
 const first=await c.propose(input(source('b'))),snapshot=JSON.parse(store.get(first).snapshot);expect(await readFile(snapshot.scriptPath,'utf8')).toBe(source('b'));await writeFile(snapshot.scriptPath,source('changed'));c.approve(first,store.get(first).identity);expect((await c.execute(first,store.get(first).identity,{revision:'test'})).state).toBe('succeeded');expect(created).toEqual(['a','b','c']);
 const next=await c.propose({...input(await readRunScript(snapshot.scriptPath,[join(store.root,'runs')])),resumeFromRunId:first});c.approve(next,store.get(next).identity);expect((await c.execute(next,store.get(next).identity,{revision:'test'})).state).toBe('succeeded');expect(created).toEqual(['a','b','c','changed','c']);expect(store.db.query("SELECT 1 FROM run_events WHERE run_id=? AND type='CallReplayed'").get(next)).toBeTruthy();
 await expect(c.propose({...input(source('b')),origin:'other',resumeFromRunId:first})).rejects.toThrow('RESUME_ORIGIN_MISMATCH');
 }finally{store.close();await rm(root,{recursive:true,force:true});}
},10000);
test('script directories validate and refuse traversal, outside paths, file and directory symlinks',async()=>{
 expect(runScriptsOption(undefined)).toBe('data');expect(()=>runScriptsOption('elsewhere')).toThrow('RUN_SCRIPTS_DIRECTORY');expect(runScriptsDirectory('/data','/project','project')).toBe('/project/.opencode/ultracode/runs');
 const root=await mkdtemp(join(tmpdir(),'uc-script-safe-'));try{const allowed=join(root,'runs');await mkdir(allowed);const outside=join(root,'outside.js');await writeFile(outside,'return 1;');await symlink(outside,join(allowed,'link.js'));await symlink(root,join(allowed,'directory'));await expect(readRunScript(outside,[allowed])).rejects.toThrow('SCRIPT_PATH_DENIED');await expect(readRunScript(join(allowed,'..','outside.js'),[allowed])).rejects.toThrow('SCRIPT_PATH_DENIED');await expect(readRunScript(join(allowed,'link.js'),[allowed])).rejects.toThrow('SCRIPT_SYMLINK');await expect(readRunScript(join(allowed,'directory','outside.js'),[allowed])).rejects.toThrow('SCRIPT_SYMLINK');}finally{await rm(root,{recursive:true,force:true});}
});
