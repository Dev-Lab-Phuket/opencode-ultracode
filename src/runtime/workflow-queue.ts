export type WorkflowAdmissionState='queued'|'running';
type Waiter={resolve:(release:()=>void)=>void;reject:(error:unknown)=>void;signal?:AbortSignal;abort:()=>void;admission?:(state:WorkflowAdmissionState)=>void};
export const DEFAULT_MAX_CONCURRENT_WORKFLOWS=10;
const shared=globalThis as typeof globalThis&{[key:symbol]:unknown};shared[Symbol.for('ultracode.workflow-queue.v1')]??={limit:DEFAULT_MAX_CONCURRENT_WORKFLOWS,active:0,queue:[]};
const state=shared[Symbol.for('ultracode.workflow-queue.v1')] as {limit:number;active:number;queue:Waiter[];claims?:Map<symbol,number>};const queue=state.queue;
export function validateWorkflowLimit(value:unknown):number{if(typeof value!=='number'||!Number.isInteger(value)||value<1||value>32)throw Error('MAX_CONCURRENT_WORKFLOWS must be an integer from 1 to 32');return value;}
export function configureWorkflowLimit(value:number){state.limit=validateWorkflowLimit(value);drain();}
// Explicit live registrations must agree; an omitted option never resets another project's capacity.
export function registerWorkflowLimit(value:unknown):()=>void{
 if(value===undefined){if(!state.claims?.size)configureWorkflowLimit(DEFAULT_MAX_CONCURRENT_WORKFLOWS);return ()=>{};}
 const limit=validateWorkflowLimit(value);state.claims??=new Map<symbol,number>();const claims=state.claims;
 if([...claims.values()].some(current=>current!==limit))throw Error('MAX_CONCURRENT_WORKFLOWS_CONFLICT: explicit settings must agree across the server');
 const token=Symbol();claims.set(token,limit);configureWorkflowLimit(limit);let released=false;
 return ()=>{if(released)return;released=true;claims.delete(token);configureWorkflowLimit(claims.values().next().value??DEFAULT_MAX_CONCURRENT_WORKFLOWS);};
}
function drain(){while(state.active<state.limit&&queue.length){const item=queue.shift()!;item.signal?.removeEventListener('abort',item.abort);if(item.signal?.aborted){item.reject(Error('CONTROLLER_INTERRUPTED'));continue;}state.active++;let released=false;const release=()=>{if(released)return;released=true;state.active--;drain();};try{item.admission?.('running');item.resolve(release);}catch(error){release();item.reject(error);}}}
export function workflowSlot(signal?:AbortSignal,admission?:(state:WorkflowAdmissionState)=>void){return new Promise<()=>void>((resolve,reject)=>{
 if(signal?.aborted){reject(Error('CONTROLLER_INTERRUPTED'));return;}
 const item:Waiter={resolve,reject,signal,admission,abort:()=>{const i=queue.indexOf(item);if(i>=0)queue.splice(i,1);signal?.removeEventListener('abort',item.abort);reject(Error('CONTROLLER_INTERRUPTED'));drain();}};
 try{if(state.active>=state.limit||queue.length)admission?.('queued');}catch(error){reject(error);return;}
 signal?.addEventListener('abort',item.abort,{once:true});queue.push(item);if(signal?.aborted)item.abort();else drain();
});}
