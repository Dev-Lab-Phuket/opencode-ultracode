import {expect,test} from 'bun:test';
import {OpenCodeAdapter} from '../../src/host/adapter';
import {DEFAULT_MAX_TOOL_CALLS,validateMaxToolCalls} from '../../src/contracts/v1';

// A running tool suspends the stall window, so an agent looping on tool calls (for example a Code Mode
// script polling forever) is bounded only by maxToolCalls. Nested Code Mode calls reach execute.before too.
async function owned(maxToolCalls?:number){
 const adapter=Object.create(OpenCodeAdapter.prototype) as any;let before:any;const interrupts:string[]=[];
 adapter.registrations=[];adapter.interruptionReasons=new Map();adapter.config=maxToolCalls===undefined?{}:{maxToolCalls};
 const none=async()=>({dispose:async()=>{}});
 adapter.ctx={session:{hook:none,interrupt:async({sessionID}:{sessionID:string})=>{interrupts.push(sessionID);}},tool:{transform:none,hook:async(name:string,fn:any)=>{if(name==='execute.before')before=fn;return {dispose:async()=>{}};}},permission:{hook:none}};
 adapter.executableAuthority=async(sessionID:string)=>sessionID==='child'?{prepared:{spec:{role:'writer'}},layers:[]}:undefined;
 await adapter.hooks();
 const call=(sessionID='child')=>before({sessionID,messageID:'msg',tool:'shell',input:{command:'true'}});
 return {adapter,call,interrupts};
}
test('an owned session that exceeds maxToolCalls is refused and interrupted once',async()=>{
 const {adapter,call,interrupts}=await owned(3);
 for(let i=0;i<3;i++)await call();
 for(let i=0;i<3;i++)await expect(call()).rejects.toThrow('TOOL_CALL_LIMIT');
 await Bun.sleep(0);
 expect(interrupts).toEqual(['child']);
 expect(adapter.interruptionReasons.get('child')).toContain('more than 3 tool calls');
});
test('sessions the run does not own are never counted',async()=>{
 const {call,interrupts}=await owned(1);
 for(let i=0;i<5;i++)await call('other');
 await call();expect(interrupts).toEqual([]);
});
test('maxToolCalls 0 disables the bound and the default allows ordinary long agents',async()=>{
 const off=await owned(0);for(let i=0;i<50;i++)await off.call();expect(off.interrupts).toEqual([]);
 const standard=await owned();for(let i=0;i<DEFAULT_MAX_TOOL_CALLS;i++)await standard.call();
 await expect(standard.call()).rejects.toThrow('TOOL_CALL_LIMIT');
});
test('maxToolCalls validation',()=>{
 expect(validateMaxToolCalls(undefined)).toBe(3000);expect(validateMaxToolCalls(0)).toBe(0);expect(validateMaxToolCalls(50)).toBe(50);
 for(const bad of [-1,1.5,'10',null,2_000_000])expect(()=>validateMaxToolCalls(bad)).toThrow('MAX_TOOL_CALLS');
});
