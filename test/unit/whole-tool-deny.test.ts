import {expect,test} from 'bun:test';
import {OpenCodeAdapter} from '../../src/host/adapter';

// OpenCode 2.4 may run a tool it hid from the model (it repairs a direct call to a Code Mode tool), so a
// whole-tool deny in any permission layer must also be enforced when the tool executes.
async function owned(layers:{action:string;resource:string;effect:'allow'|'ask'|'deny'}[][]){
 const adapter=Object.create(OpenCodeAdapter.prototype) as any;let before:any;
 adapter.registrations=[];adapter.interruptionReasons=new Map();adapter.config={};
 const none=async()=>({dispose:async()=>{}});
 adapter.ctx={session:{hook:none,interrupt:async()=>{}},tool:{transform:none,hook:async(name:string,fn:any)=>{if(name==='execute.before')before=fn;return {dispose:async()=>{}};}},permission:{hook:none}};
 adapter.executableAuthority=async()=>({prepared:{spec:{role:'writer'}},layers});
 await adapter.hooks();
 return (tool:string)=>before({sessionID:'child',messageID:'msg',tool,input:{}});
}
test('a whole-tool deny in any layer refuses execution; later allows and resource-scoped rules do not',async()=>{
 const call=await owned([[{action:'$default',resource:'*',effect:'allow'},{action:'mcp_*',resource:'*',effect:'deny'}],[{action:'*',resource:'*',effect:'allow'}]]);
 await expect(call('mcp_search')).rejects.toThrow('TOOL_PROHIBITED:mcp_search');
 await call('read');
 const scoped=await owned([[{action:'skill',resource:'*',effect:'deny'},{action:'skill',resource:'allowed',effect:'allow'}]]);
 await scoped('skill');
 const reallowed=await owned([[{action:'webfetch',resource:'*',effect:'deny'},{action:'webfetch',resource:'*',effect:'allow'}]]);
 await reallowed('webfetch');
});
