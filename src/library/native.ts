import type {Context} from '@opencode/plugin/promise/plugin';import type {Store} from '../storage/store';
import {canonical} from '../contracts/json';import {sessionDirectories,discoverWorkflows,explainWorkflow,exportWorkflow} from './workflows';import {installWorkflowCommands} from './commands';
export async function libraryAction(ctx:Context,store:Store,origin:string,input:Record<string,unknown>){
 if(store.db.query('SELECT 1 FROM owned_sessions WHERE session_id=?').get(origin))throw Error('CHILD_ACTIVATION_PROHIBITED');
 const dirs=await sessionDirectories(ctx,origin);
 if(input.action==='list'||input.action==='workflows'){const found=await discoverWorkflows(dirs);return {workflows:found.workflows.map(w=>({path:w.path,...w.meta})),diagnostics:found.diagnostics};}
 if(input.action==='explain'||input.action==='export'){if(typeof input.name!=='string')throw Error('WORKFLOW_NAME');return input.action==='explain'?explainWorkflow(dirs,input.name):exportWorkflow(dirs,input.name,input.overwrite===true);}
 throw Error('LIBRARY_ACTION');
}
export async function installLibrary(ctx:Context,action:(origin:string,input:Record<string,unknown>)=>Promise<unknown>){
 const registrations:{dispose():Promise<void>}[]=[];
 registrations.push(await installWorkflowCommands(ctx));
 for(const actionName of ['list','explain','export'])registrations.push(await ctx.command.transform(editor=>editor.add({name:'wf-'+actionName,description:actionName+' saved and built-in workflows',execute:async invocation=>{const result=await action(invocation.sessionID,{action:actionName,name:invocation.prompt.text.trim()});await ctx.session.synthetic({sessionID:invocation.sessionID,id:'msg_uc_library_'+crypto.randomUUID(),text:'Workflow library result (data): '+canonical(result)+' Explain this result without launching a workflow.',resume:true});}})));
 return {async close(){for(const r of registrations.reverse())await r.dispose();}};
}
