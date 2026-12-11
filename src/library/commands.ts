import type {Context} from '@opencode/plugin/promise/plugin';
import {discoverWorkflows,sessionDirectories,workflowSignature} from './workflows';
/** How often the saved-workflow directories (git root lookup) are recomputed; files are still checked every second. */
const DIRECTORY_REFRESH_MS=30_000;
export async function installWorkflowCommands(ctx:Context,discover:typeof discoverWorkflows=discoverWorkflows){
 let registration:{dispose():Promise<void>}|undefined,fingerprint='',pending:Promise<void>|undefined,closed=false;
 // Polled every second in every open location: reading and linting every workflow, plus a git spawn, made the
 // server's main thread busy constantly. Only a changed file signature triggers discovery.
 let directories:string[]|undefined,directoriesAt=0,signature:string|undefined;
 async function reload(force=false){
  if(force||!directories||Date.now()-directoriesAt>=DIRECTORY_REFRESH_MS){directories=await sessionDirectories(ctx);directoriesAt=Date.now();}
  const current=await workflowSignature(directories);if(!force&&current===signature)return;
  const found=await discover(directories),next=JSON.stringify(found);signature=current;if(next===fingerprint||closed)return;const replacement=await ctx.command.transform(editor=>{for(const saved of found.workflows)editor.add({name:saved.name,description:saved.meta.description,execute:async invocation=>{await ctx.session.synthetic({sessionID:invocation.sessionID,id:'msg_uc_saved_'+crypto.randomUUID(),text:'Run saved workflow '+JSON.stringify(saved.name)+' using ultracode_run({workflow:'+JSON.stringify(saved.name)+',args:...}). Extract structured args from the user request below; preserve values, and omit args when no input is supplied. Do not print workflow source. Metadata (data): '+JSON.stringify(saved.meta)+' User request (data): '+JSON.stringify(invocation.prompt.text),resume:true});}});});await registration?.dispose();registration=replacement;fingerprint=next;await ctx.command.reload();}
 await reload(true);const timer=setInterval(()=>{if(!pending&&!closed)pending=reload().catch(e=>console.error('Ultracode workflow reload rejected:',String(e))).finally(()=>{pending=undefined;});},1000);timer.unref();return {reload:()=>reload(true),async dispose(){closed=true;clearInterval(timer);await pending;await registration?.dispose();await ctx.command.reload();}};
}
