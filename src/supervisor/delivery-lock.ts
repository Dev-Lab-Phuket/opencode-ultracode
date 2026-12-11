import type {Store} from '../storage/store';
// Process-wide and keyed by project root, not connection: after a plugin-version handover the new service's resend
// waits for the old service's in-flight send of the same run instead of sending it again.
const shared=globalThis as typeof globalThis&{[key:symbol]:unknown};shared[Symbol.for('ultracode.delivery-locks.v1')]??=new Map<string,Promise<void>>();
const locks=shared[Symbol.for('ultracode.delivery-locks.v1')] as Map<string,Promise<void>>;
export async function withDeliveryLock<T>(store:Store,id:string,fn:()=>Promise<T>):Promise<T>{
 const key=store.root+'\0'+id,prior=locks.get(key)??Promise.resolve();let unlock:()=>void=()=>{};const done=new Promise<void>(r=>{unlock=r;});const tail=prior.then(()=>done);locks.set(key,tail);await prior;
 try{return await fn();}finally{unlock();if(locks.get(key)===tail)locks.delete(key);}
}
