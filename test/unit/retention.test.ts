import {expect,test} from 'bun:test';
import {mkdtemp,rm,readFile,writeFile,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../../src/storage/store';
import {retentionPolicy,retentionDefaults} from '../../src/storage/retention-policy';
import {retentionReport} from '../../src/storage/retention-report';
import {retentionRequest} from '../../src/control/retention';
import type {ControlService} from '../../src/control/service';
import type {Context} from '@opencode/plugin/promise/plugin';
async function fixture(fn:(store:Store,root:string)=>Promise<void>){const root=await mkdtemp(join(tmpdir(),'uc-retention-')),store=await Store.open(root,join(root,'data'));store.acquire();try{await fn(store,root);}finally{store.release();store.close();await rm(root,{recursive:true,force:true});}}
test('retention policy has explicit bounded integer units and off switch',()=>{
 expect(retentionPolicy()).toEqual(retentionDefaults);expect(retentionPolicy(false)).toBe(false);
 for(const value of [true,null,[],1,'off',{unknown:1},{inspectionDays:0},{inspectionDays:null},{successfulDays:1.5},{protectNewest:0},{intervalHours:169},{familyBatch:101},{artifactBatch:1001}])expect(()=>retentionPolicy(value)).toThrow('RETENTION_POLICY');
 expect(retentionPolicy({inspectionDays:1,familyBatch:1})).toEqual({...retentionDefaults,inspectionDays:1,familyBatch:1});
 const first=retentionPolicy();if(first!==false)first.inspectionDays=9;expect(retentionPolicy()).toEqual(retentionDefaults);
});
test('inventory does not mutate journal, artifacts, or source and never claims deletion eligibility',()=>fixture(async(store)=>{
 store.transaction(()=>store.db.query("INSERT INTO runs(id,identity,snapshot,state) VALUES('r','identity','{}','succeeded')").run());
 const ref=await store.artifact('r',{output:'secret prompt'});store.transaction(()=>store.reference('r',ref));
 const before=await readFile(join(store.root,'journal.sqlite')),artifact=await readFile(join(store.root,'artifacts',ref.hash));
 const report=await retentionReport(store);
 expect(report.protected).toBe(1);expect(report.candidates).toBe(0);expect(report.mutationAvailable).toBe(true);expect(report.actual.bytesDeleted).toBe(0);
 expect(report.categories.runs!.records).toBe(1);expect(report.artifacts.references.accountedBytes).toBe(ref.bytes);
 expect(JSON.stringify(report)).not.toContain('secret prompt');expect(report.sqlite.allocatedBytes).toBeGreaterThan(0);
 expect(await readFile(join(store.root,'journal.sqlite'))).toEqual(before);expect(await readFile(join(store.root,'artifacts',ref.hash))).toEqual(artifact);
}));
test('bounded artifact inventory skips symlinks and malformed names without following or deleting',()=>fixture(async(store,root)=>{
 const outside=join(root,'outside');await writeFile(outside,'untouched');await symlink(outside,join(store.root,'artifacts','a'.repeat(64)));await writeFile(join(store.root,'artifacts','unknown'),'untouched');
 const report=await retentionReport(store,{artifactBatch:1});expect(report.artifacts.scanned).toBe(1);expect(report.artifacts.skippedEntries).toBe(1);expect(report.artifacts.continuation).toBe(true);expect(await readFile(outside,'utf8')).toBe('untouched');
}));
test('empty and disabled inventory do not write startup metadata',()=>fixture(async(store)=>{const before=await readFile(join(store.root,'journal.sqlite'));for(let i=0;i<2;i++){const report=await retentionReport(store,false);expect(report.policy).toBe(false);expect(report.families).toBe(0);}expect(await readFile(join(store.root,'journal.sqlite'))).toEqual(before);}));
test('maintenance authorization rejects owned children, nested sessions and foreign projects before permission',()=>fixture(async(store,root)=>{
 const service={store} as ControlService;let assertions=0;
 const host=(directory=root,parentID?:string)=>({location:{directory:root},options:{},session:{get:async({sessionID}:{sessionID:string})=>({location:{directory},parentID:sessionID==='root'?undefined:parentID})},permission:{assert:async()=>{assertions++;}}}) as unknown as Context;
 store.transaction(()=>store.db.query('INSERT INTO host_calls VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('r',0,'hash','{}','attempt','owned','input','settled',null,null,null,store.assertOwner().epoch));
 await expect(retentionRequest(host(),service,{},'owned')).rejects.toThrow('ACTION_OWNED_CHILD_DENIED');
 await expect(retentionRequest(host(root,'root'),service,{},'nested')).rejects.toThrow('RETENTION_ROOT_SESSION_REQUIRED');
 const foreign=await mkdtemp(join(tmpdir(),'uc-retention-foreign-'));try{await expect(retentionRequest(host(foreign),service,{},'lead')).rejects.toThrow('ACTION_PROJECT_DENIED');}finally{await rm(foreign,{recursive:true,force:true});}
 expect(assertions).toBe(0);
}));
test('mutations require confirmation and native maintenance permission, then fail closed without changes',()=>fixture(async(store,root)=>{
 const service={store,runs:()=>[]} as unknown as ControlService;const assertions:unknown[]=[];let denied=false;
 const host={location:{directory:root},options:{},session:{get:async()=>({location:{directory:root}})},permission:{assert:async(input:unknown)=>{assertions.push(input);if(denied)throw Error('NATIVE_DENIED');}}} as unknown as Context;
 expect((await retentionRequest(host,service,{},'lead')).dryRun).toBe(true);
 for(const operation of ['apply','compact']){
  await expect(retentionRequest(host,service,{operation},'lead')).rejects.toThrow('RETENTION_CONFIRMATION_REQUIRED');
  if(operation==='compact')expect((await retentionRequest(host,service,{operation,confirm:true},'lead')).operation).toBe('compact');
  else expect((await retentionRequest(host,service,{operation,confirm:true},'lead')).operation).toBe('apply');
 }
 denied=true;await expect(retentionRequest(host,service,{operation:'apply',confirm:true},'lead')).rejects.toThrow('NATIVE_DENIED');
 expect(assertions).toHaveLength(3);expect(assertions[0]).toEqual({sessionID:'lead',action:'ultracode.maintenance',resources:['ultracode:project:maintenance']});
 expect(store.db.query('SELECT COUNT(*) AS n FROM runs').get()).toEqual({n:0});
}));
