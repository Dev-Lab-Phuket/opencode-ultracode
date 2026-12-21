import {test,expect} from 'bun:test';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {JSONValue} from '../../src/contracts/json';
import {FakeAdapter} from '../../src/runtime/fake-adapter';
import {Store} from '../../src/storage/store';
import {Controller} from '../../src/supervisor/controller';

const check=(command:string,exitCode=1)=>({command,exitCode});
const build=check('bun run build'),tests=check('bun test');
const failed=(description:string,candidateHash='a'.repeat(40),failedChecks=[build,tests])=>({
 passed:false,summary:description,candidateHash,failedChecks,failures:[{description}],
});
const green={passed:true,summary:'All checks passed'};

async function runUpgrade(maxFixRounds:number,verifications:(ReturnType<typeof failed>|typeof green)[]){
 const source=await readFile(new URL('../../workflows/catalog/dependency-upgrade.js',import.meta.url),'utf8');
 const labels:string[]=[];
 const adapter=new FakeAdapter(async spec=>{
  const {label}=spec;labels.push(label);
  const output:JSONValue=label==='research'?{currentMajor:'1',targetVersion:'2.0.0',breakingChanges:[]}
   :label==='impact'?{currentVersion:'1.0.0',usageSites:[]}
   :label==='plan'?{riskLevel:'trivial',steps:['Upgrade fixture'],riskNotes:'None'}
   :label.startsWith('verify:r')?verifications[Number(label.slice('verify:r'.length))-1]:'fixture';
  return {ok:true,output,usage:null};
 });
 const root=await mkdtemp(join(tmpdir(),'uc-upgrade-')),store=await Store.open(root,join(root,'data'));store.acquire();
 try{
  const controller=new Controller(store,{create:(p,s)=>adapter.create(p.spec,p.attemptId,s),async reconcile(){return {status:'unknown'};}});
  const id=await controller.propose({source,args:{package:'fixture',maxFixRounds},workspace:root,origin:'upgrade',policy:{},models:{},baseline:null});
  controller.approve(id,store.get(id).identity);
  const outcome=await controller.execute(id,store.get(id).identity,null);
  expect(outcome.state,String(outcome.error)).toBe('succeeded');
  return {value:outcome.value as Record<string,unknown>,labels:labels.filter(l=>/^(verify|fix):/.test(l))};
 }finally{store.close();await rm(root,{recursive:true,force:true});}
}

test('unchanged candidate and reworded, reordered, duplicate failures stop repair',async()=>{
 const first=failed('Compilation and tests fail');
 const second=failed('Tests red; compiler rejects fixture',first.candidateHash,[tests,build,tests]);
 const {value,labels}=await runUpgrade(3,[first,second]);
 expect(value).toMatchObject({status:'unstable',stopReason:'no_progress',rounds:1,remaining:second.failures});
 expect(labels).toEqual(['verify:r1','fix:r1:0','verify:r2']);
});

test('a changed candidate or changed check exit code keeps repair going',async()=>{
 const first=failed('Still fails');
 const second=failed(first.summary,'b'.repeat(40));
 const third=failed(first.summary,second.candidateHash,[check(build.command,2),tests]);
 const {value,labels}=await runUpgrade(3,[first,second,third,green]);
 expect(value).toMatchObject({status:'upgraded',rounds:3,remaining:[]});
 expect(value).not.toHaveProperty('stopReason');
 expect(labels).toEqual(['verify:r1','fix:r1:0','verify:r2','fix:r2:0','verify:r3','fix:r3:0','verify:r4']);
});

test('the final allowed repair is verified and its remaining failures are reported',async()=>{
 const final=failed('Failure after the last fix','b'.repeat(40));
 const {value,labels}=await runUpgrade(1,[failed('Failure before repair'),final]);
 expect(value).toMatchObject({status:'unstable',rounds:1,remaining:final.failures});
 expect(value).not.toHaveProperty('stopReason');
 expect(labels).toEqual(['verify:r1','fix:r1:0','verify:r2']);
});
