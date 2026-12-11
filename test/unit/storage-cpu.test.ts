import {expect,test} from 'bun:test';import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';import {Store} from '../../src/storage/store';import {CpuBudget} from '../../src/supervisor/cpu';
test('durable live/replay grants settle measured time and retain crash debit',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-cpu-'));const s=await Store.open(root,join(root,'data'));s.acquire();
 try{const cpu=new CpuBudget(s,'run',100);expect(cpu.grant('live')).toBe(100);cpu.settle(12.5);const next=new CpuBudget(s,'run',100);expect(next.grant('live')).toBe(87);expect(()=>next.grant('live')).toThrow('CPU_BUDGET_EXHAUSTED');expect(next.grant('replay')).toBe(100);next.settle(7);const row=s.db.query('SELECT live_ms,replay_ms FROM cpu_budget WHERE run_id=?').get('run');expect(row).toEqual({live_ms:99.5,replay_ms:7});}
 finally{s.close();await rm(root,{recursive:true,force:true});}
});
