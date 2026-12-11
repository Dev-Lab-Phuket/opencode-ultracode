import {beforeAll,expect,test} from 'bun:test';
import {buildNative} from '../../scripts/test-native';
import {run,type Adapter} from '../../src/runtime/runner';
beforeAll(buildNative,60000);
test('malformed uncertain envelope cannot manufacture terminal OUTPUT_INVALID',async()=>{
 let interrupts=0;
 const adapter:Adapter={async create(){return {result:Promise.resolve({ok:false,error:{code:'UNKNOWN',message:'lost',retryable:false,outcomeCertainty:'unknown'},usage:{cost:-1}} as never),async interrupt(){interrupts++;return 'unknown';}};}};
 const r=await run('const r=await agent("x",{label:"w",agentType:"writer"});return r.ok?false:true;',adapter,{runId:'malformed'});
 expect(r.state).toBe('failed');expect(r.error).toContain('ADAPTER_ENVELOPE_INVALID');expect(interrupts).toBe(1);expect(r.owned[0].state).toBe('unknown');expect(r.stderr).toBe('');
});
test('both native results settled before first continuation still requires guest loser join',async()=>{
 let resolveA:(v:unknown)=>void=()=>{};let resolveB:(v:unknown)=>void=()=>{};let settled=0;
 const adapter:Adapter={async create(_s,id){const result=new Promise<never>(resolve=>{const deliver=(v:unknown)=>resolve(v as never);if(id==='agent-1')resolveA=deliver;else resolveB=deliver;});if(id==='agent-2')queueMicrotask(()=>{settled=2;resolveA({ok:true,output:'a',usage:null});resolveB({ok:true,output:'b',usage:null});});return {result,async interrupt(){return 'confirmed';}};}};
 const r=await run('const a=agent("a",{label:"a",agentType:"reader"});const b=agent("b",{label:"b",agentType:"reader"});return await Promise.race([a,b]);',adapter,{runId:'settledrace'});
 expect(settled).toBe(2);expect(r.state).toBe('failed');expect(r.error).toBe('UNJOINED_WORK');expect(r.trace.filter(e=>e.type==='release')).toHaveLength(1);expect(r.owned.every(e=>e.state==='terminal')).toBe(true);expect(r.stderr).toBe('');
});
