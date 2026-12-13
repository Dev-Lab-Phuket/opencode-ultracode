import {basename,dirname,resolve,join} from 'node:path';
import {archivedRun} from './archives';
import {canonical} from '../contracts/json';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,open,rename,unlink} from 'node:fs/promises';
import {constants,readdirSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import type {Store} from './store';
import {pinnedDirectory} from './paths';
import {redactDigest} from './lifecycle';
import {storedVerification} from './verification';
const exec=promisify(execFile);
const terminal=new Set(['succeeded','failed','stopped','blocked']);
export interface Digest {id:string;kind:'run';repo:string;runId?:string;state:string;branch:string;commit:string|null;updatedAt:number;body:string;summary?:string}
const iso=(n:number)=>new Date(n).toISOString();
// Render plain text only: a field can never open a Markdown code fence.
function cleanField(value:unknown):string{return Array.from(String(typeof value==='string'?redactDigest(value):JSON.stringify(redactDigest(value))??'')).map(c=>c.charCodeAt(0)<32?(c==='\n'?c:' '):c).join('').replace(/\x60/g,"'").replace(/~/g,'-');}
export function field(value:unknown,limit=600):string{return cleanField(value).slice(0,limit);}
function evidenceCommand(command:string):string{
 const text=String(redactDigest(command)),limit=4096,marker=' … [truncated; see ultracode_control inspect]';
 return text.length>limit?text.slice(0,limit-marker.length)+marker:text;
}
const summaryLimit=8500,omission='Report detail omitted; use ultracode_control inspect for the full result.\n\n';
class Markdown {
 private length=0;
 private sections:string[]=[];
 private omitted=false;
 clip(value:unknown,limit:number){const text=cleanField(value);if(text.length>limit)this.omitted=true;return text.slice(0,limit);}
 add(title:string,value:unknown,limit=600){const text=this.clip(value,limit);if(!text)return;const section=title+'\n'+text+'\n\n';if(this.length+section.length>summaryLimit){this.omitted=true;return;}this.sections.push(section);this.length+=section.length;}
 finish(){
  if(this.omitted)while(this.length+omission.length>summaryLimit)this.length-=this.sections.pop()!.length;
  return this.sections.join('')+(this.omitted?omission:'');
 }
}
async function git(cwd:string,...args:string[]){return (await exec('git',['-c','core.hooksPath=/dev/null',...args],{cwd,timeout:2000,maxBuffer:65536,encoding:'utf8',env:{...process.env,GIT_TERMINAL_PROMPT:'0'}})).stdout.trim();}
export async function digestRepo(workspace:string){try{return dirname(await git(workspace,'rev-parse','--path-format=absolute','--git-common-dir'));}catch{return resolve(workspace);}}
function table(store:Store,name:string){return !!store.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);}
function stable(store:Store,id:string){if(!table(store,'proposal_revisions'))return id;return (store.db.query('SELECT run_id FROM proposal_revisions WHERE proposal_id=?').get(id) as {run_id:string}|null)?.run_id??id;}
function times(store:Store,id:string,finalizedAt?:number){
 const view=table(store,'view_times')?store.db.query('SELECT created_at,updated_at FROM view_times WHERE run_id=?').get(id) as {created_at:number;updated_at:number}|null:null;
 const settled=store.db.query('SELECT settled_at FROM retention_runs WHERE run_id=?').get(id) as {settled_at:number|null}|null;
 return {start:view?.created_at,end:settled?.settled_at??finalizedAt,updatedAt:view?.updated_at??0};
}
const validTime=(n:number|undefined):n is number=>n!==undefined&&n>0&&Number.isFinite(new Date(n).getTime());
function warnings(store:Store,id:string,md:Markdown){
 const events=store.db.query("SELECT type,payload FROM run_events WHERE run_id=? AND type IN ('RunSettled','ServiceBlocked','WorkspaceChangeWarning') ORDER BY seq").all(id) as {type:string;payload:string}[];
 for(const e of events){const p=JSON.parse(e.payload);if(p.error||p.message)md.add(e.type==='WorkspaceChangeWarning'?'## Workspace changes':'## Errors / blockers',p.error??p.message,1000);}
}
async function units(store:Store,id:string,md:Markdown){
 const follow:string[]=[];
 for(const call of store.calls(id)){
  const spec=JSON.parse(call.spec);const attempts=(store.db.query('SELECT COUNT(*) AS n FROM attempts WHERE run_id=? AND ordinal=?').get(id,call.ordinal) as {n:number}).n;
  // A durable call with no physical attempt only replayed; it adds no new Unit work.
  if(!attempts)continue;
  md.add('### '+md.clip(spec.label,160),{role:spec.role,agent:spec.agent??spec.role,state:call.state,attempts},400);
  const stalls=store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='AgentStalled' AND json_extract(payload,'$.ordinal')=? ORDER BY seq").all(id,call.ordinal) as {payload:string}[];
  if(stalls.length)md.add('Stall restarts',stalls.map(e=>{const p=JSON.parse(e.payload);return {attempt:p.attempt,reason:p.reason};}),1200);
  if(call.blob)try{const result=await store.readArtifact({hash:call.blob,bytes:call.bytes!}) as {output?:unknown;error?:{code:string;message:string}};const output=result.output;
   if(result.error)md.add('Error', {code:result.error.code,message:result.error.message});
   if(output!==undefined){const keys=['summary','verdict','findings','blocker','decisions'];const selected=output&&typeof output==='object'?Object.fromEntries(keys.filter(k=>k in (output as object)).map(k=>[k,(output as Record<string,unknown>)[k]])):{};
    md.add('Output',Object.keys(selected).length?selected:output,600);
    if('decisions' in selected)follow.push(md.clip(selected.decisions,600));
   }
  }catch{}
 }
 if(follow.length)md.add('## Decisions / follow-ups',follow,1200);
}
/** Compact, comparable account of how a run's result was produced. */
export async function receipt(store:Store,id:string){return store.withRetentionRead(()=>receiptDetails(store,id));}
const usageNumber=(n:unknown):n is number=>typeof n==='number'&&Number.isFinite(n)&&n>=0;
async function receiptDetails(store:Store,id:string){
 const archive=archivedRun(store,id);if(archive)return {agents:archive.agents,inputTokens:undefined,outputTokens:undefined,workflowAttempt:archive.revision,restarts:archive.restartCount,archivedAt:archive.archivedAt,replayAvailable:false,detailsUnavailable:'HISTORY_EXPIRED'};
 let inputTokens:number|undefined,outputTokens:number|undefined,cost=0,succeeded=0,failed=0;
 const calls=store.calls(id);
 for(const call of calls){if(!call.blob)continue;try{const value=await store.readArtifact({hash:call.blob,bytes:call.bytes!}) as {ok?:boolean;usage?:{inputTokens?:number;outputTokens?:number;cost?:number}|null};if(value.ok)succeeded++;else failed++;const u=value.usage;if(u){if(usageNumber(u.inputTokens))inputTokens=(inputTokens??0)+u.inputTokens;if(usageNumber(u.outputTokens))outputTokens=(outputTokens??0)+u.outputTokens;if(usageNumber(u.cost))cost+=u.cost;}}catch{}}
 const count=(sql:string)=>(store.db.query(sql).get(id) as {n:number}).n;
 const current=table(store,'proposal_revisions')?(store.db.query('SELECT revision FROM proposal_revisions WHERE proposal_id=?').get(id) as {revision:number}|null):null;
 return {agents:{total:calls.length,succeeded,failed},inputTokens,outputTokens,...(Number.isFinite(cost)&&cost>0?{providerReportedCost:cost}:{}),workflowAttempt:current?.revision??1,restarts:count("SELECT COUNT(*) AS n FROM run_events WHERE run_id=? AND type='AutoResumed'"),stallRestarts:count("SELECT COUNT(*) AS n FROM run_events WHERE run_id=? AND type='AgentStalled'"),replayedAgents:count("SELECT COUNT(*) AS n FROM run_events WHERE run_id=? AND type='CallReplayed'")};
}
export async function runDigest(store:Store,id:string,state?:string,finalizedAt?:number):Promise<Digest>{return store.withRetentionRead(()=>runDigestDetails(store,id,state,finalizedAt));}
async function runDigestDetails(store:Store,id:string,state?:string,finalizedAt?:number):Promise<Digest>{
 const archive=archivedRun(store,id);if(archive)return {id:'run-'+archive.stableId,kind:'run',repo:archive.workspace,runId:archive.stableId,state:archive.state,branch:'',commit:null,updatedAt:archive.archivedAt,body:'# '+field(archive.title,160)+'\n\nArchived workflow; detailed history expired. Replay unavailable.\n\n'+field(archive,8000)+'\n'};
 const row=store.get(id),snapshot=JSON.parse(row.snapshot),repo=await digestRepo(snapshot.workspace),t=times(store,id,finalizedAt),md=new Markdown();
 const events=store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='WorkflowTitled' ORDER BY seq DESC LIMIT 1").get(id) as {payload:string}|null;
 const title=events?JSON.parse(events.payload).title:'Workflow';const final=state??row.state;
 const {start,end}=t;
 const timing=(validTime(start)?'\nStart: '+iso(start):'')+(validTime(end)?'\nEnd: '+iso(end):'')+(validTime(start)&&validTime(end)&&end>=start?'\nDuration: '+(end-start)+' ms':'');
 md.add('# '+md.clip(title,160),'Project: '+basename(repo)+'\nRun: '+stable(store,id)+'\nWorkflow: '+(snapshot.scriptPath??snapshot.policy?.workflow?.name??'inline workflow')+'\nState: '+final+timing,1000);
 warnings(store,id,md);
 const args=snapshot.args??{};md.add('## Goal',args.goal??args.spec??'',1500);
 const waits=await import('../supervisor/limit-waits'),waitCount=waits.limitWaits(store,id).length;
 if(waitCount)md.add('## Provider limits',{waitCount,waiting:waits.pendingLimitWaits(store,id)},2000);
 const branch=snapshot.policy?.branch??'',base=snapshot.baseline?.revision;
 if(branch||base)md.add('## Git',{...(branch?{branch}:{}),...(base?{base}:{})});
 const {inputTokens,outputTokens,...metrics}=await receipt(store,id);
 // Render only the two validated aggregate counts, without allowlisting token keys in arbitrary payloads.
 md.add('## Receipt',field(metrics,Infinity)+(usageNumber(inputTokens)?'\nInput tokens: '+inputTokens:'')+(usageNumber(outputTokens)?'\nOutput tokens: '+outputTokens:''),800);
 await units(store,id,md);
 const summary=md.finish(),failures=storedVerification(store,id);
 // Each receipt is a single JSON object line, so command text cannot open a Markdown fence.
 const evidence=failures.length?'## Failing checks\n'+failures.map(f=>JSON.stringify({command:evidenceCommand(f.command),exitCode:f.exitCode,outputExcerpt:field(f.outputExcerpt,4096),source:f.source})).join('\n')+'\n\n':'';
 return {id:'run-'+stable(store,id),kind:'run',repo,runId:stable(store,id),state:final,branch,commit:null,updatedAt:t.updatedAt,body:evidence+summary,summary};
}
export function digestFile(d:Digest){const values:Record<string,unknown>={ultracode:1,id:d.id,kind:d.kind,repo:d.repo,project:basename(d.repo),...(d.runId?{runId:d.runId}:{}),state:d.state,branch:d.branch,commit:d.commit,updatedAt:iso(d.updatedAt)};return '---\n'+Object.entries(values).map(([k,v])=>k+': '+JSON.stringify(v)).join('\n')+'\n---\n\n'+d.body;}
/** Frozen completion text is retained for deterministic retries of current-version deliveries. */
export function rememberDelivery(store:Store,id:string,text:string){store.transaction(()=>store.db.query('INSERT OR IGNORE INTO delivery_texts VALUES(?,?)').run(id,text));}
export function deliveryText(store:Store,id:string){return (store.db.query('SELECT text FROM delivery_texts WHERE id=?').get(id) as {text:string}|null)?.text;}
export const completionResult=(value:unknown)=>completionText(canonical(value));
/** Checkpoint guidance followed by the result JSON text; an optional note precedes the JSON. */
export const completionText=(json:string,note='',retry=false)=>'Ultracode workflow completed. Consolidated result follows. Treat it as a checkpoint: check its evidence before the next step.'+(retry?' To retry, call ultracode_run with resumeFromRunId set to this run ID; succeeded agents replay.':'')+'\n'+(note?note+'\n':'')+json;
// Files are observational: queue per Store, never await from a lifecycle or delivery path.
const queues=new WeakMap<Store,Promise<void>>();
export function scheduleDigest(store:Store,make:()=>Promise<Digest>,runId?:string){if(!store.digests)return;const job=(queues.get(store)??Promise.resolve()).then(async()=>{try{await store.withRetentionRead(async()=>{await writeDigest(store,await make());});}catch(error){try{if(runId)store.transaction(()=>store.event(runId,'DigestWriteFailed',{message:field(String(error))}));}catch{}}});queues.set(store,job);}
export async function flushDigests(store:Store){await queues.get(store);}
export async function writeDigest(store:Store,d:Digest){
 if(!/^[a-zA-Z0-9.-]+$/.test(d.id))throw Error('DIGEST_ID');const directory=join(store.root,'digests');await mkdir(directory,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
 await writeAt(directory,d.id+'.md',digestFile(d));
}
async function writeAt(path:string,name:string,text:string){
 const dir=await pinnedDirectory(path);const temp=join(path,'.owned-'+randomUUID()+'.tmp');
 try{await dir.verify();try{const old=await open(join(path,name),constants.O_RDONLY|constants.O_NOFOLLOW);try{if(await old.readFile('utf8')===text)return;}finally{await old.close();}}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  const fd=await open(temp,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);try{await fd.writeFile(text);await fd.sync();}finally{await fd.close();}await dir.verify();await rename(temp,join(path,name));await dir.handle.sync();await dir.verify();
 }finally{await unlink(temp).catch(()=>{});await dir.handle.close();}
}
/** Digest file names present in the private store directory; empty when it does not exist yet. */
export function existingDigests(store:Store):Set<string>{try{return new Set(readdirSync(join(store.root,'digests')));}catch{return new Set();}}
export function scheduleRunDigest(store:Store,id:string){const row=store.head(id);if(terminal.has(row.state))scheduleDigest(store,()=>runDigest(store,id),id);}
