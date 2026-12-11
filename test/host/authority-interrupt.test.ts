import {test,expect} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {Store} from '../../src/storage/store';import {OpenCodeAdapter} from '../../src/host/adapter';
import type {Prepared} from '../../src/supervisor/controller';
test('interruptPrepared rechecks actual durable epoch after held inspection before native control',async()=>{
 const root=await mkdtemp(join(tmpdir(),'interrupt-authority-'));const store=await Store.open(root,join(root,'data'));const owner=store.acquire();let interrupts=0;let release!:()=>void;let entered!:()=>void;
 const inspecting=new Promise<void>(resolve=>{entered=resolve;});const held=new Promise<void>(resolve=>{release=resolve;});
 const p:Prepared={runId:'run',ordinal:1,attemptId:'attempt',sessionId:'ses_owned',inputId:'msg_owned',epoch:owner.epoch,spec:{label:'read',role:'reader',prompt:'fixture'}};
 const adapter=Object.create(OpenCodeAdapter.prototype) as OpenCodeAdapter;
 Object.assign(adapter,{config:{assertCurrent:(value:Prepared)=>{if(store.assertOwner().epoch!==value.epoch)throw Error('STALE_OWNER');},ownsSession:()=>true},ctx:{session:{interrupt:async()=>{interrupts++;}}},revoked:new Set(),inspect:async()=>{entered();await held;return {value:undefined};}});
 try{const answer=adapter.interruptPrepared(p);await inspecting;store.release();const adopted=store.acquire();expect(adopted.epoch).toBeGreaterThan(p.epoch);release();expect(await answer).toBe('unknown');expect(interrupts).toBe(0);}
 finally{store.release();store.close();await rm(root,{recursive:true,force:true});}
});
test('interruptPrepared confirms settlement only with current authority',async()=>{
 let interrupts=0;let inspected=0;const p:Prepared={runId:'run',ordinal:1,attemptId:'attempt',sessionId:'ses_owned',inputId:'msg_owned',epoch:1,spec:{label:'read',role:'reader',prompt:'fixture'}};
 const adapter=Object.create(OpenCodeAdapter.prototype) as OpenCodeAdapter;
 Object.assign(adapter,{config:{assertCurrent:()=>{},ownsSession:()=>true},ctx:{session:{interrupt:async()=>{interrupts++;}}},revoked:new Set(),inspect:async()=>({value:++inspected>1?{ok:false}:undefined})});
 expect(await adapter.interruptPrepared(p)).toBe('confirmed');expect(interrupts).toBe(1);
});
