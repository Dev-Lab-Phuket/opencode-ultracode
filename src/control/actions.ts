import type {Context} from '@opencode/plugin/promise/plugin';import type {ControlService} from './service';import {git} from '../workspaces/git';import {realpath} from 'node:fs/promises';import {resolve} from 'node:path';import {object,parseJSON} from '../contracts/json';
import {controlTarget} from './target';
export async function projectIdentity(directory:string){try{return await realpath(resolve(directory,await git(directory,'rev-parse','--git-common-dir')));}catch{return await realpath(directory);}}
export async function assertActionFamily(ctx:Context,service:ControlService,callerID:string,origin:string){
 if(service.store.db.query('SELECT 1 FROM owned_sessions WHERE session_id=? LIMIT 1').get(callerID))throw Error('ACTION_OWNED_CHILD_DENIED');
 const identities=new Map<string,Promise<string>>();const identity=(directory:string)=>{let found=identities.get(directory);if(!found){found=projectIdentity(directory);identities.set(directory,found);}return found;};
 const expected=await identity(ctx.location.directory);
 const root=async(id:string)=>{const seen=new Set<string>();for(;;){if(seen.has(id))throw Error('ACTION_SESSION_CYCLE');seen.add(id);const session=await ctx.session.get({sessionID:id});if(await identity(session.location.directory)!==expected)throw Error('ACTION_PROJECT_DENIED');if(!session.parentID)return id;id=session.parentID;}};
 if(await root(callerID)!==await root(origin))throw Error('ACTION_SESSION_FAMILY_DENIED');
}
/** Origin session of a run, read from the run-header index without loading its snapshot. */
export function runOrigin(service:ControlService,physicalId:string){return String(service.store.head(physicalId).origin);}
/** Distinct origin sessions of the project's runs; one indexed scan, never a snapshot parse per run. */
export function runOrigins(service:ControlService){return new Set((service.store.db.query("SELECT DISTINCT json_extract(snapshot,'$.origin') AS origin FROM "+service.store.runHeads).all() as {origin:unknown}[]).map(r=>String(r.origin)));}
/** Relaunch a finished run's script as the next attempt of the same workflow; results are delivered to its origin session. */
export async function retryRun(ctx:Context,service:ControlService,physicalId:string){
 const {runNative}=await import('../host/run');
 return runNative(ctx,service,runOrigin(service,physicalId),{resumeFromRunId:physicalId});
}
export async function actionRequest(ctx:Context,service:ControlService,input:unknown){
 const value=object(input);if(typeof value.sessionID!=='string'||typeof value.id!=='string'||!['pause','resume','stop','retry','dismiss','undismiss'].includes(String(value.action)))throw Error('ACTION_INPUT');
 await assertActionFamily(ctx,service,value.sessionID,value.sessionID);
 const origins=runOrigins(service);if(origins.size){let authorized=false;for(const origin of origins)try{await assertActionFamily(ctx,service,value.sessionID,origin);authorized=true;break;}catch{}if(!authorized)throw Error('ACTION_SESSION_FAMILY_DENIED');}
 const action=String(value.action);const id=controlTarget(service,String(value.id),value.sessionID).id;const origin=runOrigin(service,service.resolve(id));
 await assertActionFamily(ctx,service,value.sessionID,origin);service.store.assertOwner();
  const actual=service.resolve(id);
  if(action==='dismiss'||action==='undismiss'){service[action](actual);return {text:action+' requested.'};}
  if(action==='retry'){await retryRun(ctx,service,actual);return {text:'Retry requested.'};}
  if(action==='pause')service.pause(actual);if(action==='resume')service.resume(actual);if(action==='stop')service.stop(actual);
 return {text:action+' requested.'};
}
