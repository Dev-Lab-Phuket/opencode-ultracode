import type {Attempt} from '../runtime/runner';
// Unknown is not terminal proof. Late confirmation still owns and releases its resources.
export class RecoveryLedger {
 private entries=new Map<number,{attempt:Attempt;release?:()=>void;transferred:boolean;confirmed:boolean}>();
 constructor(private timeoutMs=5000){}
 observe(id:number,attempt:Attempt):void{const entry={attempt,transferred:false,confirmed:false,release:undefined as (()=>void)|undefined};this.entries.set(id,entry);void attempt.result.then(value=>{if(value.ok||value.error.outcomeCertainty==='known_terminal'){entry.confirmed=true;if(!entry.transferred)entry.release?.();}},()=>{});}
 adopted(id:number,release:()=>void):void{const e=this.entries.get(id);if(!e)throw Error('REPLAY_OWNERSHIP');e.release=release;if(e.confirmed&&!e.transferred)release();}
 transfer(id:number):void{const e=this.entries.get(id);if(!e)throw Error('REPLAY_OWNERSHIP');e.transferred=true;}
 async cleanup():Promise<boolean>{let unknown=false;await Promise.all([...this.entries.values()].filter(e=>!e.transferred).map(async e=>{const answer=await new Promise<'confirmed'|'unknown'>(resolve=>{const timer=setTimeout(()=>resolve('unknown'),this.timeoutMs);Promise.resolve().then(()=>e.attempt.interrupt()).then(v=>{clearTimeout(timer);if(v==='confirmed'){e.confirmed=true;e.release?.();}resolve(v);},()=>{clearTimeout(timer);resolve('unknown');});});if(answer==='confirmed'||e.confirmed)e.release?.();else unknown=true;}));return unknown;}
}
