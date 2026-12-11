import type {Adapter,Attempt} from './runner';
import type {AgentSpec,Outcome} from '../contracts/v1';
export class FakeAdapter implements Adapter {
 readonly events:{type:string;agentId:string}[]=[];
 active=0;peak=0;
 constructor(private readonly behavior:(spec:AgentSpec,id:string)=>Promise<Outcome>=async spec=>({ok:true,output:spec.prompt,usage:null}),private readonly creationMs=0,private readonly uncertain=false){}
 async create(spec:AgentSpec,agentId:string,signal:AbortSignal):Promise<Attempt>{
  this.events.push({type:'creating',agentId});if(this.creationMs)await Bun.sleep(this.creationMs);
  this.events.push({type:'created',agentId});this.active++;this.peak=Math.max(this.peak,this.active);
  let done=false;const finish=()=>{if(!done){done=true;this.active--;}};
  const result=Promise.resolve().then(()=>this.behavior(spec,agentId)).then(v=>{finish();this.events.push({type:'settled',agentId});return v;},e=>{finish();throw e;});
  const interrupt=async():Promise<'confirmed'|'unknown'>=>{this.events.push({type:'interrupt',agentId});if(this.uncertain)return 'unknown';finish();return 'confirmed';};
  if(signal.aborted)this.events.push({type:'created-after-abort',agentId});
  return {result,interrupt};
 }
}
