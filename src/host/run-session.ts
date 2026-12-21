import type {Context} from '@opencode/plugin/promise/plugin';
import {createHash,randomUUID} from 'node:crypto';
import {realpath} from 'node:fs/promises';
import type {Store} from '../storage/store';
import type {Delivery} from '../supervisor/controller';
import {deliveryText} from '../storage/digests';
import {terminalRunStates} from '../control/run-states';
import {RELAY_PROVIDER,RELAY_MODEL,relay,releaseHeld,isHeld,relayReady,type RelayOwner} from './relay';
import {originDirectory} from './origin';
/**
 * One run session per workflow attempt, a child of the launching lead. Its single relay turn stays open while the
 * workflow runs, so the host reports to the lead once: when that turn answers with the consolidated result.
 * Units are children of the run session, so their own host reports never wake the lead.
 */
interface Row {run_id:string;session_id:string;mode:'relay'|'legacy';delivery_id:string|null}
export const HOLD_TEXT='Ultracode is running this workflow in the background. Its agents appear as subagents of this session, and the consolidated result is reported to the launching session when the workflow finishes. Interrupting this session stops the workflow.';
const RESUME_TEXT='Continue reporting this Ultracode workflow.';
const fingerprint=(text:string)=>createHash('sha256').update(text.trim()).digest('hex');
const sameDirectory=async(a:string,b:string)=>{if(a===b)return true;try{return await realpath(a)===await realpath(b);}catch{return false;}};
export function runSessionTable(store:Store){
 if(store.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='run_sessions'").get())return;
 store.transaction(()=>{
  store.db.exec('CREATE TABLE IF NOT EXISTS run_sessions(run_id TEXT PRIMARY KEY,session_id TEXT NOT NULL,mode TEXT NOT NULL,delivery_id TEXT);CREATE INDEX IF NOT EXISTS run_sessions_session ON run_sessions(session_id)');
  // Runs that existed before run sessions keep their units under the lead and the synthetic lead completion.
  store.db.exec("INSERT OR IGNORE INTO run_sessions SELECT id,'','legacy',NULL FROM runs");
 });
}
export interface RunSessionDeps {
 host(runId:string):Context;title(runId:string):string;active(runId:string):boolean;stop(runId:string):void;
 /** Completion delivery straight to the lead, for runs without a usable run session. */
 legacy(runId:string):Delivery;
}
type Message=Awaited<ReturnType<Context['session']['context']>>[number];
const assistantText=(m:Message)=>m.type==='assistant'?m.content.filter(c=>c.type==='text').map(c=>c.type==='text'?c.text:'').filter(t=>t.length>0).join('\n\n'):undefined;
export class RunSessions implements RelayOwner {
 private reportingPrompts=new Map<string,string>();
 private closingAt=0;private shutting=false;private stopping:(()=>void)|undefined;private stopped=new Promise<void>(resolve=>{this.stopping=resolve;});
 /** Host calls made while the service shuts down may never settle; shutdown abandons them, and restart recovery redoes the step. */
 private live<T>(work:Promise<T>):Promise<T>{if(this.shutting)return Promise.reject(Error('SERVICE_SUSPENDED'));return Promise.race([work,this.stopped.then(()=>{throw Error('SERVICE_SUSPENDED');})]);}
 constructor(readonly store:Store,private deps:RunSessionDeps){runSessionTable(store);relay.owners.add(this);}
 /** A host location is being disposed: cancelled turns from now on are shutdown, reload or eviction, not a user interrupt. */
 closing(){this.closingAt=Date.now();}
 /** The service is suspended: abandon pending run-session host calls so shutdown never waits on them. */
 abort(){this.shutting=true;this.stopping?.();}
 detach(){relay.owners.delete(this);}
 private row(runId:string){return this.store.db.query('SELECT * FROM run_sessions WHERE run_id=?').get(runId) as Row|null;}
 private bySession(sessionID:string){return this.store.db.query("SELECT * FROM run_sessions WHERE session_id=? AND mode='relay'").get(sessionID) as Row|null;}
 private setLegacy(runId:string){this.store.transaction(()=>this.store.db.query("INSERT INTO run_sessions VALUES(?,'','legacy',NULL) ON CONFLICT(run_id) DO UPDATE SET mode='legacy'").run(runId));}
 mode(runId:string):'relay'|'legacy'{return this.row(runId)?.mode??'relay';}
 /** Directory of a run session that was moved into its run workspace; its units are attached there. */
 placedDirectory(runId:string):string|undefined{
  if(this.mode(runId)!=='relay')return undefined;
  const row=this.store.db.query("SELECT json_extract(payload,'$.directory') AS directory FROM run_events WHERE run_id=? AND type='RunSessionPlaced' ORDER BY seq LIMIT 1").get(runId) as {directory:string}|null;
  return row?.directory??undefined;
 }
 /** Run session that parents this run's units, created and holding its turn; undefined keeps units under the lead. */
 async prepare(runId:string):Promise<string|undefined>{
  if(this.mode(runId)==='legacy')return undefined;
  const ctx=this.deps.host(runId);
  // Before any unit exists, a host without a working relay keeps the previous layout rather than failing the run.
  const fresh=!this.store.db.query('SELECT 1 FROM host_calls WHERE run_id=? LIMIT 1').get(runId);
  try{
   if(!this.row(runId)&&!await this.live(relayReady(ctx)))throw Error('RELAY_MODEL_UNAVAILABLE');
   const sessionID=await this.session(runId);
   if(!isHeld(sessionID)&&!this.row(runId)?.delivery_id){if(!await this.live(relayReady(ctx)))throw Error('RELAY_MODEL_UNAVAILABLE');const text=await this.live(this.started(runId,sessionID))?RESUME_TEXT:HOLD_TEXT;await this.live(ctx.session.prompt({sessionID,id:'msg_'+randomUUID(),text,resume:true,metadata:{ultracodeRun:runId}}));}
   return sessionID;
  }catch(error){
   // Only a missing relay model falls back; host or migration failures retry through normal recovery.
   if(this.shutting||!String(error).includes('RELAY_MODEL_UNAVAILABLE'))throw error;
   this.store.transaction(()=>this.store.event(runId,'RunSessionUnavailable',{message:String(error).slice(0,512)}));
   // Existing units stay where they are: their identity names the run session as parent.
   const row=this.row(runId);if(!fresh&&row?.mode==='relay')return row.session_id;
   this.setLegacy(runId);return undefined;
  }
 }
 private async started(runId:string,sessionID:string){
  const messages=await this.deps.host(runId).session.context({sessionID});
  return messages.some(m=>m.type==='user'||(m.type==='compaction'&&m.status==='completed'));
 }
 private async session(runId:string){
  const ctx=this.deps.host(runId);
  let row=this.row(runId);
  if(!row){this.store.transaction(()=>this.store.db.query("INSERT OR IGNORE INTO run_sessions VALUES(?,?,'relay','')").run(runId,'ses_'+randomUUID()));row=this.row(runId)!;}
  if(row.mode!=='relay')throw Error('RUN_SESSION_LEGACY');
  if(await this.live(ctx.session.get({sessionID:row.session_id}).then(()=>true,()=>false))){await this.placement(runId,row.session_id);return row.session_id;}
  const origin=String(this.store.head(runId).origin),lead=await this.live(ctx.session.get({sessionID:origin}));
  // Inherits the lead's permissions like any child, so units keep today's policy; the relay itself never calls tools.
  await this.live(ctx.session.create({id:row.session_id,parentID:origin,title:this.deps.title(runId),agent:'ultracode',model:{providerID:RELAY_PROVIDER,id:RELAY_MODEL},location:{directory:originDirectory(ctx,lead)},metadata:{...lead.metadata,ultracodeRun:{runId}}}));
  this.store.transaction(()=>this.store.event(runId,'RunSessionStarted',{sessionId:row.session_id}));
  await this.placement(runId,row.session_id);
  return row.session_id;
 }
 /** Units take their parent's location, so a run in another worktree moves its run session there before any unit
  * exists; its units are then attached children working in that worktree. Runs that already have units keep their
  * layout, so recorded unit identities never change; a placed run session that was recreated is placed again. */
 private async placement(runId:string,sessionID:string){
  const placed=!!this.store.db.query("SELECT 1 FROM run_events WHERE run_id=? AND type='RunSessionPlaced' LIMIT 1").get(runId);
  if(!placed&&this.store.db.query('SELECT 1 FROM host_calls WHERE run_id=? LIMIT 1').get(runId))return;
  const ctx=this.deps.host(runId),workspace=this.store.head(runId).workspace;
  // attachWorktreeAgents:false only stops new placements; a run already placed keeps its layout and recorded identities.
  if(!placed&&ctx.options?.attachWorktreeAgents===false)return;
  // Hosts without session move keep units detached in the run workspace.
  if(!workspace||typeof (ctx.session as {move?:unknown}).move!=='function')return;
  // Units inherit the run session's recorded location string, so placement records the host's own value.
  const at=async()=>{const directory=(await this.live(ctx.session.get({sessionID}))).location?.directory;return directory&&await sameDirectory(directory,workspace)?directory:undefined;};
  // Every host read and move shares one failure policy: before placement it falls back to detached units,
  // after placement (or during shutdown) it is fatal so recovery retries.
  try{
   let directory=await at();if(directory&&placed)return;
   if(!directory){
    await this.live(ctx.session.move({sessionID,directory:workspace} as Parameters<Context['session']['move']>[0]));
    // The host applies a move asynchronously.
    const deadline=Date.now()+10_000;directory=await at();
    while(!directory){if(Date.now()>=deadline)throw Error('RUN_SESSION_PLACEMENT_UNCONFIRMED');await Bun.sleep(50);directory=await at();}
   }
   // Runs in the lead's own directory need no placement record; their units are attached as before.
   const lead=await this.live(ctx.session.get({sessionID:String(this.store.head(runId).origin)}));
   if(!placed&&!await sameDirectory(originDirectory(ctx,lead),workspace))this.store.transaction(()=>this.store.event(runId,'RunSessionPlaced',{sessionId:sessionID,directory}));
  }catch(error){
   // Once units are attached to a placed run session, a misplaced one must not run them; recovery retries.
   if(placed||this.shutting)throw error;
   this.store.transaction(()=>this.store.event(runId,'RunSessionPlacementFailed',{message:String(error).slice(0,512)}));
  }
 }
 async answer(sessionID:string):Promise<string|undefined|null>{
  let row:Row|null;try{row=this.bySession(sessionID);}catch{return null;}if(!row)return null;
  if(row.delivery_id){
   const text=deliveryText(this.store,row.delivery_id);
   if(text!==undefined){
    const {status,reported,open}=await this.deliveryEvidence(row.run_id,sessionID,text);
    if(reported)return 'This workflow already reported its result.';
    if(status==='unknown'&&!open)return 'This workflow’s result delivery could not be verified.';
    return text;
   }
  }
  let state:string;try{state=this.store.head(row.run_id).state;}catch{return 'This workflow run is no longer available.';}
  // Running, paused, recovering or still preparing its result: hold until the delivery answers.
  if(!terminalRunStates.has(state)||this.deps.active(row.run_id))return undefined;
  // A prepared completion has not begun reporting. Hold for send() instead of reporting on a wake.
  if(this.store.db.query('SELECT 1 FROM completion_deliveries WHERE run_id=?').get(row.run_id))return undefined;
  return 'Workflow '+state+'.';
 }
 /** A held turn was cancelled. Only a user interrupt records an interrupted idle; shutdown and reload record none. */
 cancelled(sessionID:string){
  let row:Row|null;try{row=this.bySession(sessionID);}catch{return;}if(!row||row.delivery_id)return;
  const runId=row.run_id,at=Date.now();if(at-this.closingAt<10_000)return;
  void (async()=>{for(let i=0;i<25;i++){await Bun.sleep(200);if(!relay.owners.has(this)||Date.now()-this.closingAt<10_000)return;
   let messages:Message[];try{messages=await this.deps.host(runId).session.context({sessionID});}catch{continue;}
   if(messages.some(m=>m.type==='idle'&&(m as {outcome?:string}).outcome==='interrupted'&&((m as {time?:{created?:number}}).time?.created??0)>=at-2000)){if(this.row(runId)?.delivery_id)return;try{this.deps.stop(runId);}catch{/* already settled */}return;}
  }})().catch(()=>{});
 }
 /** A run that settled without a completion delivery (for example stopped while paused) still ends its held turn. */
 settled(runId:string){
  const row=this.row(runId);if(!row||row.mode!=='relay'||row.delivery_id||!isHeld(row.session_id))return;
  let state:string;try{state=this.store.head(runId).state;}catch{return;}
  if(terminalRunStates.has(state)&&!this.store.db.query('SELECT 1 FROM completion_deliveries WHERE run_id=?').get(runId))releaseHeld(row.session_id,'Workflow '+state+'.');
 }
 /** A completed answer proves delivery; a later idle proves the host already reported it to the lead. */
 private async deliveryEvidence(runId:string,sessionID:string,text:string){
  const messages=await this.deps.host(runId).session.context({sessionID}),expected=fingerprint(text),cut=messages[0];
  const answer=messages.findIndex(m=>{const content=assistantText(m);return content!==undefined&&!!(m as {time?:{completed?:number}}).time?.completed&&fingerprint(content)===expected;});
  const idle=messages.map(m=>m.type).lastIndexOf('idle'),prompt=this.reportingPrompts.get(sessionID);
  // An arbitrary wake after a cut is not evidence of an open reporting turn.
  const open=prompt!==undefined&&messages.some((m,i)=>i>idle&&m.type==='user'&&m.id===prompt);
  return {status:answer>=0?'accepted':cut?.type==='compaction'&&cut.status==='completed'?'unknown':'absent',reported:answer>=0&&idle>answer,open} as const;
 }
 delivery(runId:string):Delivery{
  const legacy=()=>this.deps.legacy(runId);
  return {
   inspect:async id=>{if(this.mode(runId)==='legacy')return legacy().inspect(id);try{const row=this.row(runId),text=deliveryText(this.store,id);if(!row||text===undefined)return 'unknown';
    // Only a new row's empty ID proves dispatch never began; old NULL rows still need transcript evidence.
    if(row.delivery_id==='')return 'absent';
    if(!await this.deps.host(runId).session.get({sessionID:row.session_id}).then(()=>true,()=>false))return 'absent';return (await this.deliveryEvidence(runId,row.session_id,text)).status;}catch{return 'unknown';}},
   send:async(id,value)=>{
    if(this.mode(runId)==='legacy')return legacy().send(id,value);
    const text=deliveryText(this.store,id);if(text===undefined)throw Error('DELIVERY_TEXT_REQUIRED');
    const ctx=this.deps.host(runId),existing=this.row(runId);
    // A run that never got a run session, or whose relay is gone, reports straight to the lead.
    const live=existing?await ctx.session.get({sessionID:existing.session_id}).then(()=>true,()=>false):false;
    if(!live&&!await relayReady(ctx)){this.setLegacy(runId);return legacy().send(id,value);}
    const sessionID=await this.session(runId);
    this.store.transaction(()=>this.store.db.query('UPDATE run_sessions SET delivery_id=? WHERE run_id=?').run(id,runId));
    try{
     if(!releaseHeld(sessionID,text)){
      if(!await relayReady(ctx)){this.setLegacy(runId);return legacy().send(id,value);}
      const promptID='msg_'+randomUUID();this.reportingPrompts.set(sessionID,promptID);
      await this.live(ctx.session.prompt({sessionID,id:promptID,text:RESUME_TEXT,resume:true,metadata:{ultracodeRun:runId}}));
     }
     // Bounded and shutdown-aware; restart retries only with definitive absence.
     for(const deadline=Date.now()+10_000;;){if((await this.deliveryEvidence(runId,sessionID,text)).status==='accepted')return;if(Date.now()>=deadline||this.shutting)throw Error('DELIVERY_UNCONFIRMED');await Bun.sleep(50);}
    }finally{this.reportingPrompts.delete(sessionID);}
   },
  };
 }
}
