import {Store} from '../storage/store';
// FIFO admission within each run; workspaces and model tiers never exclude calls.
export class Admission {
 private active=new Map<string,number>();private recovered=new Map<string,()=>void>();
 private queue:{runId:string;attemptId:string;signal:AbortSignal;resolve:(release:()=>void)=>void;reject:(e:Error)=>void}[]=[];
 constructor(private store:Store,private cap=16){}
 confirmTerminal(attemptId:string):void{this.recovered.get(attemptId)?.();}
 adopt(runId:string,attemptId:string):()=>void{
  const existing=this.recovered.get(attemptId);if(existing)return existing;
  if((this.active.get(runId)??0)>=this.cap)throw Error('RECOVERED_CAP_EXCEEDED');
  this.store.assertOwner();return this.slot(runId,attemptId);
 }
 private slot(runId:string,attemptId:string):()=>void{
  this.active.set(runId,(this.active.get(runId)??0)+1);let done=false;
  const release=()=>{if(done)return;done=true;const count=(this.active.get(runId)??1)-1;if(count)this.active.set(runId,count);else this.active.delete(runId);this.recovered.delete(attemptId);this.pump();};this.recovered.set(attemptId,release);return release;
 }
 enter(runId:string,attemptId:string,signal:AbortSignal):Promise<()=>void>{
  return new Promise((resolve,reject)=>{this.queue.push({runId,attemptId,signal,resolve,reject});signal.addEventListener('abort',()=>this.pump(),{once:true});this.pump();});
 }
 private pump():void{
  for(let i=0;i<this.queue.length;){
   const item=this.queue[i];if(item.signal.aborted){this.queue.splice(i,1);item.reject(Error('ADMISSION_ABORTED'));continue;}
   if((this.active.get(item.runId)??0)>=this.cap){i++;continue;}
   this.queue.splice(i,1);try{this.store.assertOwner();item.resolve(this.slot(item.runId,item.attemptId));}catch(e){item.reject(e as Error);}
  }
 }
}
