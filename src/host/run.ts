import type {Context} from '@opencode/plugin/promise/plugin';
import type {ControlService} from '../control/service';
import {object} from '../contracts/json';
import {agentConfiguration,resolvePluginOptions} from './configuration';
import {originDirectory,resolveOriginAgent} from './origin';
export async function nativeOptions(ctx:Context,origin:string){
 if(ctx.location)ctx=await resolvePluginOptions(ctx);
 const session=await ctx.session.get({sessionID:origin});
 const configuration=await agentConfiguration(ctx);const modelName=(model:{providerID:string;id:string}|undefined)=>model?model.providerID+'/'+model.id:undefined;let fallbackPromise:Promise<string|undefined>|undefined;const fallback=()=>{fallbackPromise??=(async()=>{if(session.model)return modelName(session.model);const model=modelName((await resolveOriginAgent(ctx,session))?.model);if(model)return model;let selected:string|undefined;if(ctx.model?.transform){const probe=await ctx.model.transform(editor=>{const model=editor.default.get();if(model)selected=model.providerID+'/'+model.modelID;});await probe.dispose();}return selected;})();return fallbackPromise;};const agents:Record<string,string>={},models:Record<string,string>={},agentNotes:Record<string,string>={};
 for(const role of Object.keys(configuration.roles))agents[role]='ultracode';
 for(const [role,definition] of Object.entries(configuration.roles)){let agentModel:string|undefined;const name=agents[role];if(name)agents[role]=name;if(name!==undefined){if(typeof name!=='string'||!name)throw Error('AGENT_MAPPING_REQUIRED:'+role);try{const agent=(await ctx.agent.get({agentID:name})).data;if(!agent)throw Error('missing');agentModel=modelName(agent.model);}catch{throw Error('AGENT_UNAVAILABLE:'+role+':'+name);}}const selected=definition.model??agentModel??await fallback();if(selected===undefined)continue;if(typeof selected!=='string'||!selected.includes('/'))throw Error('MODEL_MAPPING_REQUIRED:'+role);models[role]=selected;}
 return {models,agents,agentNotes,...configuration,limitWaits:ctx.options.limitWaits??2,limitHorizonMs:ctx.options.limitHorizonMs??86400000,stallMs:ctx.options.stallMs??600000,inheritOriginPermissions:ctx.options.inheritOriginPermissions===true,rules:[{action:'*',resource:'*',effect:'allow'}]};
}
export async function runNative(ctx:Context,service:ControlService,origin:string,input:Record<string,unknown>){
 if(service.store.db.query('SELECT 1 FROM owned_sessions WHERE session_id=?').get(origin))throw Error('CHILD_ACTIVATION_PROHIBITED');
 if(ctx.location)ctx=await resolvePluginOptions(ctx);
 const retryByTitle=ctx.options.retryByTitle;if(retryByTitle!==undefined&&typeof retryByTitle!=='boolean')throw Error('RETRY_BY_TITLE_BOOLEAN');
 const sequentialWarnings=ctx.options.sequentialWarnings;if(sequentialWarnings!==undefined&&typeof sequentialWarnings!=='boolean')throw Error('SEQUENTIAL_WARNINGS_BOOLEAN');
 if(ctx.options.roadmaps===false&&(input.roadmapId!==undefined||input.milestoneId!==undefined||input.roadmapPlan!==undefined))throw Error('ROADMAPS_DISABLED');
 // An explicit run workspace is resolved once: the session directory, a subdirectory, or a linked worktree of the same repository.
 if(input.workspace!==undefined){if(typeof input.workspace!=='string'||!input.workspace.trim())throw Error('WORKSPACE_INPUT: expected a directory path');const {validateWorkspacePlacement}=await import('../workspaces/invoking');input={...input,workspace:(await validateWorkspacePlacement(input.workspace,originDirectory(ctx,await ctx.session.get({sessionID:origin})))).directory};}
 if(typeof input.resumeFromRunId==='string'){const {assertReplayAvailable}=await import('../storage/archives');assertReplayAvailable(service.store,service.resolve(input.resumeFromRunId));}
 // A bare retry reuses the previous attempt's stored script, args and budget.
 if(typeof input.resumeFromRunId==='string'&&input.source===undefined&&input.scriptPath===undefined&&input.workflow===undefined){input={...service.retryInput(input.resumeFromRunId),...input};}
 if(input.scriptPath!==undefined){if(typeof input.scriptPath!=='string'||input.source!==undefined)throw Error('SCRIPT_INPUT: supply source or scriptPath');const {readRunScript,runScriptsDirectory}=await import('../library/run-scripts');const {sessionDirectories}=await import('../library/workflows');const allowed=[runScriptsDirectory(service.store.root,service.store.project,undefined),...await sessionDirectories(ctx,origin)];input={...input,source:await readRunScript(input.scriptPath,allowed)};}
 if(input.workflow!==undefined){if(typeof input.workflow!=='string'||input.source!==undefined||input.scriptPath!==undefined)throw Error('WORKFLOW_INPUT');const {resolveWorkflow,sessionDirectories}=await import('../library/workflows');const saved=await resolveWorkflow(await sessionDirectories(ctx,origin),input.workflow);input={...input,source:saved.source,title:input.title??saved.meta.name};}
 if(typeof input.source!=='string')throw Error('SOURCE_REQUIRED');
 const budget=input.budget;if(budget!==undefined&&(typeof budget!=='number'||!Number.isSafeInteger(budget)||budget<1))throw Error('BUDGET_OPTION: expected a positive token count');const {discoverWorkflows,sessionDirectories}=await import('../library/workflows');const saved=await discoverWorkflows(await sessionDirectories(ctx,origin));input={...input,...(budget!==undefined?{budget}:{}),workflows:saved.workflows.map(w=>({name:w.meta.name,source:w.source}))};
 return service.run({...input,argsPresent:Object.hasOwn(input,'args'),origin,retryByTitle:retryByTitle!==false,sequentialWarnings:sequentialWarnings!==false,...await nativeOptions(ctx,origin)},ctx);
}
