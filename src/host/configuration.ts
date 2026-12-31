import type {Context} from '@opencode/plugin/promise/plugin';
import type {EffortRole as importEffortRole} from './effort';
import {match,type Rule} from './policy';
import {readFile,stat} from 'node:fs/promises';import {dirname,join} from 'node:path';import {homedir} from 'node:os';
import {object} from '../contracts/json';import {roleDenied,type RolePolicy} from '../agents/role-policy';
import {validateMaxToolCalls,validateStallMs} from '../contracts/v1';
import {validateLimitOptions} from './limits';
import {projectCapacity} from '../storage/store';
import {retentionPolicy} from '../storage/retention-policy';
import {validateWorkflowLimit} from '../runtime/workflow-queue';
import {completionResultChars,promptWarningChars} from '../storage/completion';
import {resourceSignalsOption} from './resources';
import {leadDelegationOption} from './lead-delegation';
import {problemReportsOption} from '../storage/problems';
export interface RoleDefinition extends RolePolicy,importEffortRole {model?:string;variant?:string;temperature?:number}
export interface AgentConfiguration {roles:Record<string,RoleDefinition>;prompts:Record<string,string[]>;promptSources:Record<string,string[]>}
export const builtinRoles={reader:{base:'writer'},writer:{base:'writer'},reviewer:{base:'writer'},verifier:{base:'writer'}} as const;
export function mergeOptions(...layers:Record<string,unknown>[]){const result:Record<string,unknown>={};for(const layer of layers){const roles={...object(result.roles??{})};for(const [name,value] of Object.entries(object(layer.roles??{})))roles[name]={...object(roles[name]??{}),...object(value)};Object.assign(result,layer);if(Object.keys(roles).length)result.roles=roles;}return result;}
export async function resolvePluginOptions(ctx:Context){
 const layers:Record<string,unknown>[]=[];const dirs=[];let dir:string=ctx.location.directory;while(true){dirs.unshift(dir);const parent=dirname(dir);if(parent===dir)break;dir=parent;}
 const global=(process.env.OPENCODE_CONFIG_DIR??join(process.env.XDG_CONFIG_HOME??join(homedir(),'.config'),'opencode'));
 const rootIndex=dirs.findIndex(d=>{try{return require('node:fs').existsSync(join(d,'.git'));}catch{return false;}});if(rootIndex>0)dirs.splice(0,rootIndex);const paths=[...new Set([join(global,'opencode.json'),...dirs.flatMap(d=>[join(d,'opencode.json'),join(d,'.opencode','opencode.json')])])];
 for(const path of paths){try{if((await stat(path)).size>2*1024*1024)throw Error('CONFIG_FILE_LIMIT');const config=Bun.JSON5.parse(await readFile(path,'utf8')) as {plugins?:{package?:string;options?:Record<string,unknown>}[]};for(const entry of config.plugins??[]){if(entry&&typeof entry==='object'&&typeof entry.package==='string'&&/opencode-ultracode/.test(entry.package)){const options={...(entry.options??{})};layers.push(options);}}}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw Error('ULTRACODE_CONFIG: '+path+': '+String(error));}}
 // OpenCode passes one selected registration's options, not a merged map. Re-read matching entries in precedence order.
 const digests=mergeOptions(ctx.options,...layers).digests;if(digests!==undefined&&typeof digests!=='boolean')throw Error('DIGESTS_BOOLEAN');
 const roadmaps=mergeOptions(ctx.options,...layers).roadmaps;if(roadmaps!==undefined&&typeof roadmaps!=='boolean')throw Error('ROADMAPS_BOOLEAN');
 const resumeInterruptedTools=mergeOptions(ctx.options,...layers).resumeInterruptedTools;if(resumeInterruptedTools!==undefined&&typeof resumeInterruptedTools!=='boolean')throw Error('RESUME_INTERRUPTED_TOOLS_BOOLEAN');
 const failOnRefusedTools=mergeOptions(ctx.options,...layers).failOnRefusedTools;if(failOnRefusedTools!==undefined&&typeof failOnRefusedTools!=='boolean')throw Error('FAIL_ON_REFUSED_TOOLS_BOOLEAN');
 const stopLeftoverCommands=mergeOptions(ctx.options,...layers).stopLeftoverCommands;if(stopLeftoverCommands!==undefined&&typeof stopLeftoverCommands!=='boolean')throw Error('STOP_LEFTOVER_COMMANDS_BOOLEAN');
 const attachWorktreeAgents=mergeOptions(ctx.options,...layers).attachWorktreeAgents;if(attachWorktreeAgents!==undefined&&typeof attachWorktreeAgents!=='boolean')throw Error('ATTACH_WORKTREE_AGENTS_BOOLEAN');
  const serviceHandover=mergeOptions(ctx.options,...layers).serviceHandover;if(serviceHandover!==undefined&&typeof serviceHandover!=='boolean')throw Error('SERVICE_HANDOVER_BOOLEAN');
 const options=mergeOptions(ctx.options,...layers);completionResultChars(options.completionResultChars);promptWarningChars(options.promptWarningChars);validateMaxToolCalls(options.maxToolCalls);resourceSignalsOption(options.resourceSignals);problemReportsOption(options.problemReports);leadDelegationOption(options.leadDelegation);if(options.maxConcurrentWorkflows!==undefined)validateWorkflowLimit(options.maxConcurrentWorkflows);projectCapacity(options.projectCapacityBytes);retentionPolicy(options.retention);return {...ctx,options} as Context;
}
export async function agentConfiguration(ctx:Context):Promise<AgentConfiguration>{
 if(ctx.options.stallMs!==undefined)validateStallMs(ctx.options.stallMs);
 validateLimitOptions(ctx.options.limitWaits,ctx.options.limitHorizonMs);
 const roles:Record<string,RoleDefinition>=structuredClone(builtinRoles);if(ctx.options.roles!==undefined)for(const [name,value] of Object.entries(object(ctx.options.roles))){if(!Object.hasOwn(builtinRoles,name))throw Error('ROLE_NAME:'+name);const supplied=object(value);for(const key of Object.keys(supplied))if(!['model','variant','temperature','defaultEffort','maxEffort','effort','skills','mcps','allow','deny','permissions'].includes(key))throw Error('ROLE_OPTION:'+name+':'+key);const role:Record<string,unknown>={...roles[name],...supplied};if(!['reader','writer'].includes(String(role.base)))throw Error('ROLE_BASE:'+name);for(const key of ['agent','model','prompt','promptAppend','variant'])if(role[key]!==undefined&&typeof role[key]!=='string')throw Error('ROLE_OPTION:'+name+':'+key);for(const key of ['allow','deny','skills','mcps'])if(role[key]!==undefined&&(!Array.isArray(role[key])||!(role[key] as unknown[]).every(x=>typeof x==='string')))throw Error('ROLE_OPTION:'+name+':'+key);if(role.temperature!==undefined&&(typeof role.temperature!=='number'||!Number.isFinite(role.temperature)))throw Error('ROLE_TEMPERATURE');for(const key of ['defaultEffort','maxEffort'])if(role[key]!==undefined&&!['low','medium','high','xhigh','max'].includes(String(role[key])))throw Error('ROLE_EFFORT:'+name);if(role.effort!==undefined)for(const [level,mapping] of Object.entries(object(role.effort))){if(!['low','medium','high','xhigh','max'].includes(level))throw Error('ROLE_EFFORT:'+name);for(const [key,value] of Object.entries(object(mapping)))if(!['model','variant'].includes(key)||typeof value!=='string'||!value)throw Error('ROLE_EFFORT_MAPPING:'+name);}roles[name]=role as unknown as RoleDefinition;}
 if(ctx.options.inheritOriginPermissions!==undefined&&typeof ctx.options.inheritOriginPermissions!=='boolean')throw Error('INHERIT_ORIGIN_PERMISSIONS_BOOLEAN');for(const [name,role] of Object.entries(roles))if(role.permissions!==undefined){if(!Array.isArray(role.permissions)||!role.permissions.every(r=>r&&typeof r.action==='string'&&r.action.length>0&&(r.resource===undefined||typeof r.resource==='string')&&['allow','ask','deny'].includes(r.effect)))throw Error('ROLE_PERMISSIONS:'+name);}
 const prompts:Record<string,string[]>={},promptSources:Record<string,string[]>={};
 return {roles,prompts,promptSources};
}
export function hookEnforcedDenials(definition:RoleDefinition,rules:Rule[]){return rules.filter((rule,index)=>rule.effect==='deny'&&roleDenied(definition,rule.action)&&rules.slice(index+1).some(later=>later.effect!=='deny'&&match(rule.action,later.action)&&(later.resource==='*'||later.resource===rule.resource))).map(rule=>rule.action).filter((action,index,all)=>all.indexOf(action)===index);}
