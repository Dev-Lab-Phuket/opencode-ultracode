import {test,expect} from 'bun:test';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {installLeadDelegation,leadDelegationOption,leadEditDenied,leadInstruction,DEFAULT_ALLOW_PATHS} from '../../src/host/lead-delegation';
import {resolvePluginOptions} from '../../src/host/configuration';

test('lead delegation is off unless agents are listed, and rejects malformed options',()=>{
 expect(leadDelegationOption(undefined)).toBeUndefined();
 expect(leadDelegationOption({})).toBeUndefined();
 expect(leadDelegationOption({agents:[]})).toBeUndefined();
 expect(leadDelegationOption({agents:['lead']})).toMatchObject({agents:['lead'],allowPaths:DEFAULT_ALLOW_PATHS});
 expect(()=>leadDelegationOption(true)).toThrow('LEAD_DELEGATION_OBJECT');
 expect(()=>leadDelegationOption({agents:'lead'})).toThrow('LEAD_DELEGATION_AGENTS');
 expect(()=>leadDelegationOption({agents:['']})).toThrow('LEAD_DELEGATION_AGENTS');
 // The plugin's own workflow agent must keep editing, or no writer could work.
 expect(()=>leadDelegationOption({agents:['ultracode']})).toThrow('LEAD_DELEGATION_AGENTS');
 expect(()=>leadDelegationOption({agents:['lead'],allowPaths:[1]})).toThrow('LEAD_DELEGATION_ALLOW_PATHS');
 expect(()=>leadDelegationOption({agents:['lead'],denyActions:'shell'})).toThrow('LEAD_DELEGATION_DENY_ACTIONS');
 expect(()=>leadDelegationOption({agents:['lead'],agent:['x']})).toThrow('LEAD_DELEGATION_UNKNOWN_KEY: agent');
});

test('edit-style actions are denied outside the allowed paths only',()=>{
 const o=leadDelegationOption({agents:['lead']})!;
 expect(leadEditDenied(o,'edit',['src/app.ts'])).toBe(true);
 expect(leadEditDenied(o,'edit',['.opencode/workflows/fix.js'])).toBe(false);
 // One path segment only: nested folders are not silently allowed.
 expect(leadEditDenied(o,'edit',['.opencode/workflows/nested/fix.js'])).toBe(true);
 expect(leadEditDenied(o,'edit',['.opencode/workflows/fix.js','src/app.ts'])).toBe(true);
 expect(leadEditDenied(o,'edit',[])).toBe(true);
 expect(leadEditDenied(o,'mcp_files_write_file',['src/app.ts'])).toBe(true);
 expect(leadEditDenied(o,'read',['src/app.ts'])).toBe(false);
 expect(leadEditDenied(o,'shell',['git status'])).toBe(false);
 const extra=leadDelegationOption({agents:['lead'],allowPaths:[],denyActions:['lean-ctx_ctx_patch']})!;
 expect(leadEditDenied(extra,'lean-ctx_ctx_patch',['*'])).toBe(true);
 expect(leadEditDenied(extra,'edit',['.opencode/workflows/fix.js'])).toBe(true);
});

test('instruction text is static and plain',()=>{
 const o=leadDelegationOption({agents:['lead']})!;
 expect(leadInstruction(o)).toBe(leadInstruction(o));
 expect(leadInstruction(o)).toContain('writer workflow');
 expect(leadInstruction(o)).toContain('.opencode/workflows/*');
 expect(leadInstruction(o)).not.toMatch(/IMPORTANT|MUST|CRITICAL/);
});

test('the permission hook denies listed agents, keeps unlisted ones, and fails closed when the agent lookup fails',async()=>{
 let evaluate:((event:any)=>Promise<void>)|undefined;const sessions:Record<string,unknown>={lead:{agent:'lead'},other:{agent:'other'}};
 const ctx={session:{hook:async()=>({dispose:async()=>{}}),get:async({sessionID}:{sessionID:string})=>{if(!(sessionID in sessions))throw Error('SESSION_LOOKUP_FAILED');return sessions[sessionID];}},permission:{hook:async(_:string,fn:any)=>{evaluate=fn;return {dispose:async()=>{}};}}} as never;
 await installLeadDelegation(ctx,leadDelegationOption({agents:['lead']})!);
 const event=(sessionID:string)=>({sessionID,action:'edit',resources:['src/app.ts'],effect:'allow'} as any);
 const lead=event('lead');await evaluate!(lead);expect(lead.effect).toBe('deny');
 const other=event('other');await evaluate!(other);expect(other.effect).toBe('allow');
 await expect(evaluate!(event('missing'))).rejects.toThrow('SESSION_LOOKUP_FAILED');
});

test('startup validates the option',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-lead-options-')),previous=process.env.OPENCODE_CONFIG_DIR;
 try{await mkdir(join(root,'.git'));process.env.OPENCODE_CONFIG_DIR=join(root,'global');const context=(options:Record<string,unknown>)=>({options,location:{directory:root}} as never);
  await expect(resolvePluginOptions(context({leadDelegation:{agents:'build'}}))).rejects.toThrow('LEAD_DELEGATION_AGENTS');
  expect((await resolvePluginOptions(context({leadDelegation:{agents:['build']}}))).options).toMatchObject({leadDelegation:{agents:['build']}});
 }finally{if(previous===undefined)delete process.env.OPENCODE_CONFIG_DIR;else process.env.OPENCODE_CONFIG_DIR=previous;await rm(root,{recursive:true,force:true});}
});
