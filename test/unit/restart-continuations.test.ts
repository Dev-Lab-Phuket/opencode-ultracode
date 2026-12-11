import {expect,test} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Controller,type Prepared} from '../../src/supervisor/controller';
import {Store} from '../../src/storage/store';
import {installDurableAdapter,restartContinuations,recoveryObservation} from '../../src/host/durable';

test('restart continuation journal is turn-bound, stable across reopen, and bounded by existing restart allowance',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-restart-journal-'));let store=await Store.open(root,join(root,'data'));store.acquire();
 try{
  const controller=new Controller(store,{} as never),id=await controller.propose({source:'return null;',args:null,workspace:root,origin:'origin',policy:{},models:{},baseline:null});
  const p={attemptId:'attempt'} as Prepared;
  expect(restartContinuations(store,id,p,true,'turn1')).toEqual([]);
  store.transaction(()=>store.event(id,'AutoResumed',{count:1}));
  const first=restartContinuations(store,id,p,true,'turn1');expect(first).toHaveLength(1);
  expect(first[0]!.text).toContain('external state or durable receipts');expect(first[0]!.text).toContain('Do not replay the interrupted invocation');
  expect(restartContinuations(store,id,p,true,'turn2')).toEqual([]);
  expect(recoveryObservation(store,id,p,'unchanged',100)).toBe(100);
  expect(recoveryObservation(store,id,p,'unchanged',200)).toBe(100);
  store.release();store.close();store=await Store.open(root,join(root,'data'));store.acquire();
  store.transaction(()=>store.event(id,'AutoResumed',{count:2}));
  expect(restartContinuations(store,id,p,true,'turn1')).toEqual(first);
  expect(recoveryObservation(store,id,p,'unchanged',300)).toBe(100);
  expect(recoveryObservation(store,id,p,'progress',400)).toBe(400);
  expect(recoveryObservation(store,id,p,'progress',500)).toBe(400);
  expect(store.db.query("SELECT 1 FROM run_events WHERE run_id=? AND type='RestartObservation'").all(id)).toHaveLength(2);
  const second=restartContinuations(store,id,p,true,'turn2');expect(second[0]!.id).not.toBe(first[0]!.id);
  expect(restartContinuations(store,id,p)).toEqual([...first,...second]);
  expect(store.db.query("SELECT 1 FROM run_events WHERE run_id=? AND type='RestartContinuation'").all(id)).toHaveLength(2);
  expect(restartContinuations(store,id,{attemptId:'another'} as Prepared)).toEqual([]);
 }finally{store.close();await rm(root,{recursive:true,force:true});}
});
test('interrupted tool option rejects non-booleans before installing native hooks',async()=>{
 for(const value of ['true',0,null,{}])await expect(installDurableAdapter({options:{resumeInterruptedTools:value}} as never,{} as never,'run',true)).rejects.toThrow('RESUME_INTERRUPTED_TOOLS_BOOLEAN');
});
