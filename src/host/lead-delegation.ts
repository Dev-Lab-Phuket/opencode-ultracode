import type {Context} from '@opencode/plugin/promise/plugin';
import {match} from './policy';
/** Opt-in: named lead agents hand every project change to writer workflows instead of editing files themselves. */
export interface LeadDelegation {agents:string[];allowPaths:string[];denyActions:string[]}
export const DEFAULT_EDIT_ACTIONS=['edit','write','patch','apply_patch','ast_grep_replace','*write_file','*edit_file','*apply_patch'];
export const DEFAULT_ALLOW_PATHS=['.opencode/workflows/*'];
const KEYS=['agents','allowPaths','denyActions'];
function strings(value:unknown,code:string):string[]|undefined{
 if(value===undefined)return undefined;
 if(!Array.isArray(value)||value.some(item=>typeof item!=='string'||!item.trim()))throw Error(code);
 return value as string[];
}
/** Undefined when the option is absent or lists no agents: nothing is installed. */
export function leadDelegationOption(value:unknown):LeadDelegation|undefined{
 if(value===undefined)return undefined;
 if(!value||typeof value!=='object'||Array.isArray(value))throw Error('LEAD_DELEGATION_OBJECT');
 const raw=value as Record<string,unknown>;
 for(const key of Object.keys(raw))if(!KEYS.includes(key))throw Error('LEAD_DELEGATION_UNKNOWN_KEY: '+key);
 const agents=strings(raw.agents,'LEAD_DELEGATION_AGENTS')??[];
 // Workflow agents run as the plugin's own agent; delegating their edits would stop every writer.
 if(agents.includes('ultracode'))throw Error('LEAD_DELEGATION_AGENTS');
 const allowPaths=strings(raw.allowPaths,'LEAD_DELEGATION_ALLOW_PATHS')??DEFAULT_ALLOW_PATHS;
 const denyActions=[...DEFAULT_EDIT_ACTIONS,...(strings(raw.denyActions,'LEAD_DELEGATION_DENY_ACTIONS')??[])];
 return agents.length?{agents,allowPaths,denyActions}:undefined;
}
export function leadInstruction(o:LeadDelegation){
 const paths=o.allowPaths.length?' Only these paths stay editable for you: '+o.allowPaths.join(', ')+'.':'';
 return 'Ultracode lead delegation is on for you. Never change project files yourself, however small the change: code, config, docs, dependency and formatting changes all go to a writer workflow through ultracode_run, and that workflow explores the code it needs. This overrides any guidance to do small work yourself. Your file-editing tools are denied.'+paths+' You still read the task, decide, launch and check workflows, and run read-only and version-control commands.';
}
/** Edit-style action whose target is outside the allowed paths. Resources are project-relative for files in the project. */
export function leadEditDenied(o:LeadDelegation,action:string,resources:readonly string[]){
 if(!o.denyActions.some(pattern=>match(action,pattern)))return false;
 return !resources.length||resources.some(resource=>!o.allowPaths.some(pattern=>match(resource,pattern,true)));
}
export async function installLeadDelegation(ctx:Context,o:LeadDelegation){
 const registrations:{dispose():Promise<void>}[]=[];
 const isLead=async(sessionID:string,agent?:string)=>{
  // A failed lookup rejects the hook, so the edit stops rather than passing as an unlisted agent.
  const id=agent??(await ctx.session.get({sessionID})).agent;
  return id!==undefined&&o.agents.includes(String(id));
 };
 try{
  // Static text, so provider prompt caches stay valid between turns.
  registrations.push(await ctx.session.hook('context',async event=>{if(o.agents.includes(String(event.agent)))event.system.push({type:'text',text:leadInstruction(o)});}));
  registrations.push(await ctx.permission.hook('evaluate',async event=>{
   if(event.effect==='deny'||!leadEditDenied(o,event.action,event.resources))return;
   if(!await isLead(event.sessionID,event.agent===undefined?undefined:String(event.agent)))return;
   event.effect='deny';event.message='LEAD_EDIT_DELEGATED: this lead does not change project files; launch a writer workflow with ultracode_run.';
  }));
 }catch(error){for(const registration of registrations.reverse())await registration.dispose().catch(()=>{});throw error;}
 return {dispose:async()=>{for(const registration of registrations.reverse())await registration.dispose().catch(()=>{});}};
}
