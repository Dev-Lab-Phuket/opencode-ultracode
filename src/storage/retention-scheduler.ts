import type {Store} from './store';
import {closeArtifactScan} from './retention-files';
import {closeScriptScan} from './retention-scripts';
import {retentionPolicy,type RetentionSetting} from './retention-policy';
import {lastRetentionSweep,runRetentionMaintenance,type RetentionClock} from './retention-store';
/** Maintenance is synchronous on the shared server and runs beside live workflows, so a tick yields after about this long
 * in each phase and the next one continues a second later. */
const TICK_BUDGET_MS=100;
/** One deferred task owned by the shared service, not by tabs. Errors never enter the journal. */
export class RetentionScheduler {
 private continuation=false;private retryAt=0;
 /** Busy readers retry at 30 seconds; errors retain the normal policy backoff. */
 get nextDelay(){return Math.max(0,this.retryAt-this.clock())||(this.continuation?1000:this.policy===false?0:this.policy.intervalHours*3600000);}
 private timer?:ReturnType<typeof setTimeout>;private stopped=false;private pending?:Promise<void>;
 readonly policy:RetentionSetting;status:{lastError?:string;lastTick?:number}={};
 constructor(private store:Store,setting:unknown=undefined,private clock:RetentionClock=Date.now){this.policy=retentionPolicy(setting);}
 assertPolicy(setting:unknown){if(JSON.stringify(retentionPolicy(setting))!==JSON.stringify(this.policy))throw Error('RETENTION_POLICY_CONFLICT: plugin instances sharing a project must use the same retention policy');}
 get scheduled(){return !!this.timer;}
 start(){if(this.stopped||this.policy===false||this.timer||this.pending)return;this.schedule(1000);}
 private schedule(delay:number){this.timer=setTimeout(()=>{this.timer=undefined;void this.tick().finally(()=>{if(!this.stopped&&this.policy!==false)this.schedule(this.nextDelay);});},delay);this.timer.unref();}
 /** Direct deterministic seam: no sleeps, no native/provider calls. */
 async tick(force=false):Promise<void>{
  if(this.stopped||this.policy===false)return;if(this.pending)return this.pending;
  this.pending=Promise.resolve().then(()=>{
   if(this.stopped||this.policy===false)return;const now=this.clock(),last=lastRetentionSweep(this.store);
   const archiveCursor=(this.store.db.query('SELECT cursor FROM archive_sweeps WHERE id=1').get() as {cursor:number}|null)?.cursor??0;
   if(!force&&now<this.retryAt)return;
   if(!force&&!this.continuation&&last&&!last.cursor&&!archiveCursor&&now-last.last_sweep_at<this.policy.intervalHours*3600000)return;
   if(this.store.maintenanceBusy){this.continuation=true;this.retryAt=now+30000;this.status={lastTick:now,lastError:'RETENTION_BUSY'};return;}
   const result=runRetentionMaintenance(this.store,this.policy,this.clock,undefined,TICK_BUDGET_MS);this.retryAt=0;this.continuation=result.continuation;this.status={lastTick:now};
  }).catch(error=>{this.continuation=false;this.retryAt=this.clock()+(this.policy===false?86400000:this.policy.intervalHours*3600000);closeArtifactScan(this.store);closeScriptScan(this.store);this.status={lastTick:this.clock(),lastError:/OWNER/.test(String(error))?'RETENTION_OWNER_UNAVAILABLE':/CAPACITY|SQLITE_FULL|QUOTA/.test(String(error))?'RETENTION_CAPACITY_BLOCKED':'RETENTION_SWEEP_FAILED'};}).finally(()=>{this.pending=undefined;});
  return this.pending;
 }
 stop(){this.stopped=true;closeArtifactScan(this.store);closeScriptScan(this.store);if(this.timer)clearTimeout(this.timer);this.timer=undefined;}
 async close(){this.stop();await this.pending;}
}
