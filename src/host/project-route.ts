/** Process-wide request admission shared by independently loaded server bundles. */
class ProjectRoute<Endpoint> {
 private endpoint?:Endpoint;
 private active=0;
 private idle=new Set<()=>void>();
 private gate?:Promise<void>;

 async run<T>(handler:(endpoint:Endpoint)=>T|Promise<T>):Promise<T>{
  while(this.gate)await this.gate;
  const endpoint=this.endpoint;if(!endpoint)throw Error('ULTRACODE_SERVICE_UNAVAILABLE');
  // There is no await between choosing an endpoint and acquiring its lease.
  this.active++;
  try{return await handler(endpoint);}finally{this.active--;this.notifyIdle();}
 }
 publish(endpoint:Endpoint){this.endpoint=endpoint;}
 clear(endpoint:Endpoint){if(this.endpoint===endpoint)this.endpoint=undefined;}
 /** Claims admission only when idle. Unlock preserves the endpoint unless publication or retirement changed it. */
 prepare():undefined|(()=>void){
  if(this.active||this.gate)return;
  let resolve!:()=>void;const gate=new Promise<void>(done=>{resolve=done;});this.gate=gate;
  return ()=>{if(this.gate!==gate)return;this.gate=undefined;resolve();this.notifyIdle();};
 }
 whenIdle(handler:()=>void):()=>void{
  this.idle.add(handler);this.notifyIdle();return ()=>{this.idle.delete(handler);};
 }
 private notifyIdle(){
  for(const handler of this.idle){if(this.active||this.gate)break;this.idle.delete(handler);try{handler();}catch(error){console.error('Ultracode idle callback failed:',String(error));}}
 }
}
const globals=globalThis as typeof globalThis&{[key:symbol]:unknown};
const key=Symbol.for('ultracode.project-request-routes.v1');
globals[key]??=new Map();const routes=globals[key] as Map<string,ProjectRoute<unknown>>;
export function projectRoute<Endpoint>(root:string):ProjectRoute<Endpoint>{
 let route=routes.get(root);if(!route){route=new ProjectRoute();routes.set(root,route);}
 return route as ProjectRoute<Endpoint>;
}
/** A disposing location stops admitting work immediately, but its Context stays live until admitted work settles. */
export function createLocationRequests(){
 let active=0,closed=false,resolve!:()=>void;
 const drained=new Promise<void>(done=>{resolve=done;});
 return {
  async run<T>(handler:()=>T|Promise<T>):Promise<T>{
   if(closed)throw Error('ULTRACODE_LOCATION_UNAVAILABLE');
   active++;try{return await handler();}finally{if(!--active&&closed)resolve();}
  },
  close(){closed=true;if(!active)resolve();return drained;},
 };
}
