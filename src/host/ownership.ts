import type {Context} from '@opencode/plugin/promise/plugin';
import * as Tool from '@opencode/plugin/promise/tool';
import type {Store} from '../storage/store';
import {handoverInProgress} from './project-owner';
export const OWNED_CHILD_RECONNECT_BLOCKED='OWNED_CHILD_RECONNECT_BLOCKED';
interface Boundary {authorize(sessionID:string,guard:()=>Promise<void>):()=>void}
const boundaries=new WeakMap<Context,WeakMap<Store,Promise<Boundary>>>();
const shared=globalThis as typeof globalThis&{[key:symbol]:unknown};const key=Symbol.for('ultracode.child-guards.v1');shared[key]??=new Map<string,Map<string,()=>Promise<void>>>();const guardsByRoot=shared[key] as Map<string,Map<string,()=>Promise<void>>>;
// Connection that installed each guard, shared by plugin versions, so a successor replaces guards of a retired one.
shared[Symbol.for('ultracode.child-guard-stores.v1')]??=new WeakMap<()=>Promise<void>,Store>();const guardStores=shared[Symbol.for('ultracode.child-guard-stores.v1')] as WeakMap<()=>Promise<void>,Store>;
/** Install during plugin setup BEFORE reconnect/admission. Ownership is durable, never metadata. */
export function installOwnershipBoundary(ctx:Context,store:Store):Promise<Boundary>{
 let stores=boundaries.get(ctx);if(!stores){stores=new WeakMap();boundaries.set(ctx,stores);}const existing=stores.get(store);if(existing)return existing;
 const ready=(async()=>{
  let guards=guardsByRoot.get(store.root);if(!guards){guards=new Map();guardsByRoot.set(store.root,guards);}const activeGuards=guards;
  const ownedIDs=new Set((store.db.query('SELECT session_id FROM owned_sessions').all() as {session_id:string}[]).map(row=>row.session_id));
  const once=async(sessionID:string)=>{
   store.assertOwner();const guard=activeGuards.get(sessionID);
   // Binding a guard does not arbitrate the host's startup drain against our restart continuation.
   if(!guard)throw new Tool.Error({message:OWNED_CHILD_RECONNECT_BLOCKED});
   await guard();
  };
  const check=async(sessionID:string)=>{
   // Guards are shared by every plugin version in the process, so a session a newer version owns after a handover is
   // guarded here too (its location may still run this version).
   if(!ownedIDs.has(sessionID)&&!activeGuards.has(sessionID))return;
   // While a newer plugin version takes the project over, its agents wait briefly for the new owner instead of failing.
   for(;;){try{await once(sessionID);return;}catch(error){if(!handoverInProgress(store.root))throw error;}await Bun.sleep(100);}
  };
  await ctx.tool.hook('execute.before',async event=>check(event.sessionID));
  await ctx.session.hook('context',async event=>check(event.sessionID));
  await ctx.permission.hook('evaluate',async event=>check(event.sessionID));
  return {authorize(sessionID:string,guard:()=>Promise<void>){
   const previous=activeGuards.get(sessionID);
   // A guard left by a connection that handed the project over is superseded; any other duplicate is an error.
   if(previous&&!guardStores.get(previous)?.retired)throw Error('DUPLICATE_NATIVE_OWNER');
   ownedIDs.add(sessionID);activeGuards.set(sessionID,guard);guardStores.set(guard,store);
   return ()=>{if(activeGuards.get(sessionID)===guard)activeGuards.delete(sessionID);};
  }};
 })();stores.set(store,ready);return ready;
}
