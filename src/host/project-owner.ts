import {realpath} from 'node:fs/promises';import {dirname,resolve} from 'node:path';import {git} from '../workspaces/git';import {Store,projectCapacity} from '../storage/store';
import {PLUGIN_VERSION,SERVICE_PROTOCOL,newerVersion} from './version';
/** How a project service hands its project to a newer plugin version: `active` lists the runs it drives now;
 * `retire` stops driving them (native sessions keep running), records the suspension and releases ownership. */
export interface Retirement {prepare?():undefined|(()=>void);active():string[];retire():Promise<unknown>}
/**
 * One open journal per project in this process, shared by every location and plugin version. Fields after `closing`
 * form the cross-version contract (SERVICE_PROTOCOL); openings made before it have no `protocol` and are never
 * handed over, so their locations keep joining them until they unload.
 */
interface Opening {store:Store;refs:number;closing?:Promise<void>;version?:string;protocol?:number;retirement?:Retirement;retired?:boolean;handoverFailed?:boolean;handedOver?:{from:string;runs:string[]};unlock?:()=>void}
const globalOwners=globalThis as typeof globalThis&{[key:symbol]:unknown};const ownerKey=Symbol.for('ultracode.project-owners.v1');globalOwners[ownerKey]??=new Map();const openings=globalOwners[ownerKey] as Map<string,Promise<Opening>>;
// Current owning connection per project, so a chain of handed-over connections always answers for the live owner.
globalOwners[Symbol.for('ultracode.project-current.v1')]??=new Map();const current=globalOwners[Symbol.for('ultracode.project-current.v1')] as Map<string,Store>;
// Project roots with a handover in progress: owned sessions briefly wait for the successor's guard instead of failing.
globalOwners[Symbol.for('ultracode.project-handovers.v1')]??=new Map();const inProgress=globalOwners[Symbol.for('ultracode.project-handovers.v1')] as Map<string,number>;
export function handoverInProgress(root:string){const until=inProgress.get(root);if(until===undefined)return false;if(until>Date.now())return true;inProgress.delete(root);return false;}
const handovers=new WeakSet<Promise<Opening>>();
/** Bounds the old service's shutdown: past it the takeover continues, and the ownership fence stops late old writes. */
export const RETIRE_TIMEOUT_MS=30_000;
const HANDOVER_GRACE_MS=15_000;
/** A location of an older version still setting up its service has not offered retirement yet; newer locations wait. */
const SETUP_WAIT_MS=60_000;
export async function canonicalProject(directory:string){try{const common=await realpath(resolve(directory,await git(directory,'rev-parse','--git-common-dir')));return dirname(common);}catch{return realpath(directory);}}
/**
 * A newer plugin version takes the project over: it opens its own connection, the previous service stops driving its
 * runs and releases ownership, then the new connection takes ownership with the next epoch. The opening is replaced
 * at once, so concurrent joiners wait for the new one instead of starting a second handover.
 */
function handOver(key:string,pending:Promise<Opening>,previous:Opening,project:string,data:string,capacity:number,unlock?:()=>void){
 // Pinned until the handover ends; from now on the previous version's locations unload without closing anything.
 previous.refs++;previous.retired=true;const root=previous.store.root;inProgress.set(root,Date.now()+RETIRE_TIMEOUT_MS+HANDOVER_GRACE_MS);
 const self:{promise?:Promise<Opening>}={};
 const next=(async():Promise<Opening>=>{
  let store:Store;
  // Opening first: if it fails, nothing was stopped and the previous service keeps the project.
  try{store=await Store.open(project,data,{project:projectCapacity(capacity)});}
  catch(error){previous.retired=false;previous.handoverFailed=true;if(openings.get(key)===self.promise)openings.set(key,pending);inProgress.delete(root);unlock?.();throw error;}
  const retirement=previous.retirement!;let runs:string[]=[];try{runs=retirement.active();}catch{/* resumed as after a restart */}
  let timer:ReturnType<typeof setTimeout>|undefined;const retiring=Promise.resolve().then(()=>retirement.retire());retiring.catch(()=>{});
  try{await Promise.race([retiring,new Promise<void>(r=>{timer=setTimeout(r,RETIRE_TIMEOUT_MS);timer.unref?.();})]);}catch{/* the fence below still stops it */}finally{clearTimeout(timer);}
  // Takes over the previous row even when its release failed or timed out; any other live owner still refuses.
  try{store.acquire(previous.store.owner);}catch(error){
   try{
    try{store.close();}catch{/* Preserve the acquisition failure and still release request admission. */}
    // Never leave this process's row behind: the next location opens the project afresh and recovers its runs.
    try{previous.store.release();}catch{/* already released */}previous.store.retire(()=>undefined);
   }finally{inProgress.delete(root);unlock?.();}
   throw error;
  }
  current.set(root,store);previous.store.retire(()=>current.get(root));
  return {store,refs:0,version:PLUGIN_VERSION,protocol:SERVICE_PROTOCOL,unlock,handedOver:{from:previous.version??'unknown',runs}};
 })();self.promise=next;
 // The previous connection stays open for its version's readers until its last location unloads.
 const unpin=()=>{
  if(--previous.refs)return;
  if(previous.retired){previous.store.close();return;}
  // The successor could not open and every location of the previous version unloaded meanwhile: shut it down here.
  if(openings.get(key)===pending)openings.delete(key);
  void Promise.resolve().then(()=>previous.retirement!.retire()).catch(()=>{}).finally(()=>{if(current.get(root)===previous.store)current.delete(root);previous.store.close();});
 };void next.then(unpin,unpin);
 handovers.add(next);openings.set(key,next);
 // A short grace after the takeover covers the new service binding the adopted runs' agents; then checks expire.
 void next.then(()=>{inProgress.set(root,Date.now()+HANDOVER_GRACE_MS);},()=>{if(openings.get(key)===next)openings.delete(key);});
}
interface OwnerReference {release():boolean;dispose(close:()=>Promise<void>):Promise<void>;disposeIfLast(close:()=>Promise<void>):Promise<void>}
export interface ProjectOwner extends OwnerReference {
 store:Store;project:string;retain():OwnerReference;
 retirement(retirement:Retirement):void;handedOver():{from:string;runs:string[]}|undefined;
 finishHandover():void;failInitialization(close:()=>Promise<void>):Promise<void>;retryHandover():Promise<ProjectOwner>|undefined;handoverDeferred:boolean;
}
export async function projectOwner(directory:string,data:string,capacity=projectCapacity(),options:{handover?:boolean;routed?:boolean}={}):Promise<ProjectOwner>{
 const project=await canonicalProject(directory),key=resolve(data)+'|'+project;let pending=openings.get(key);
 if(!pending){pending=Store.open(project,data,{project:projectCapacity(capacity)}).then(store=>{try{store.acquire();}catch(error){store.close();throw error;}current.set(store.root,store);return {store,refs:0,version:PLUGIN_VERSION,protocol:SERVICE_PROTOCOL};});openings.set(key,pending);void pending.catch(()=>{if(openings.get(key)===pending)openings.delete(key);});}
 let entry:Opening;
 // A handover whose takeover failed was dropped from the registry; the next attempt opens the project afresh.
 try{entry=await pending;}catch(error){if(handovers.has(pending)&&openings.get(key)!==pending)return projectOwner(directory,data,capacity,options);throw error;}
 if(entry.closing){await entry.closing;return projectOwner(directory,data,capacity,options);}
 // Handed over (or replaced) while this call waited: join the replacement.
 if(entry.retired||openings.get(key)!==pending)return projectOwner(directory,data,capacity,options);
 // A routed server never takes over a pre-baseline service: its outstanding requests cannot be drained.
 const eligible=()=>options.handover!==false&&!entry.handoverFailed&&entry.protocol===SERVICE_PROTOCOL&&typeof entry.version==='string'&&newerVersion(PLUGIN_VERSION,entry.version);
 const retryHandover=()=>{
  const retirement=entry.retirement;
  if(!eligible()||entry.retired||entry.closing||openings.get(key)!==pending||!retirement||(options.routed&&!retirement.prepare))return;
  const unlock=retirement.prepare?.();if(retirement.prepare&&!unlock)return;
  handOver(key,pending,entry,project,data,capacity,unlock);return projectOwner(directory,data,capacity,options);
 };
 if(entry.store.limits.project!==capacity)throw Error('PROJECT_CAPACITY_CONFLICT: plugin instances sharing a project must use the same projectCapacityBytes');
 if(eligible()){
  for(const deadline=Date.now()+SETUP_WAIT_MS;!entry.retirement&&!entry.retired&&!entry.closing&&openings.get(key)===pending&&Date.now()<deadline;)await Bun.sleep(50);
  if(entry.retired||entry.closing||openings.get(key)!==pending)return projectOwner(directory,data,capacity,options);
  const takingOver=retryHandover();if(takingOver)return takingOver;
 }
 const forget=()=>{if(current.get(entry.store.root)===entry.store)current.delete(entry.store.root);};
 const finishHandover=()=>{const unlock=entry.unlock;entry.unlock=undefined;unlock?.();};
 // Also used for failed initialization while one or more joining locations still hold references.
 const closeOpening=(close:()=>Promise<void>)=>{
  entry.closing??=Promise.resolve().then(close).finally(()=>{forget();if(openings.get(key)===pending)openings.delete(key);finishHandover();});
  return entry.closing;
 };
 const retain=():OwnerReference=>{
  entry.refs++;let released=false;
  const dispose=async(close:()=>Promise<void>)=>{
   if(released)return;released=true;if(--entry.refs)return;
   if(entry.retired){entry.store.close();return;}
   // Keep the opening visible until shutdown has suspended work and released the journal.
   await closeOpening(close);
  };
  return {
   release(){if(released)return false;released=true;if(--entry.refs)return false;if(openings.get(key)===pending)openings.delete(key);forget();finishHandover();return true;},
   dispose,
   // A newly joined location may have its reference but not yet have registered its host context.
   async disposeIfLast(close){if(entry.refs===1)await dispose(close);},
  };
 };
 return {...retain(),store:entry.store,project,retain,finishHandover,failInitialization:closeOpening,retryHandover,handoverDeferred:eligible()&&!!entry.retirement?.prepare,
  retirement(retirement){entry.retirement??=retirement;},
  handedOver(){const value=entry.handedOver;entry.handedOver=undefined;return value;},
 };
}
