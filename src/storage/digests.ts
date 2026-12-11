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
export function field(value:unknown,limit=600):string{return Array.from(String(typeof value==='string'?redactDigest(value):JSON.stringify(redactDigest(value))??'')).map(c=>c.charCodeAt(0)<32?(c==='\n'?c:' '):c).join('').replace(/\x60/g,"'").replace(/~/g,'-').slice(0,limit);}
class Markdown {
 text='';
 add(title:string,value:unknown,limit=600){const text=field(value,limit);if(!text)return;const section=title+'\n'+text+'\n\n';if(this.text.length+section.length<=8500)this.text+=section;}
}
async function git(cwd:string,...args:string[]){return (await exec('git',['-c','core.hooksPath=/dev/null',...args],{cwd,timeout:2000,maxBuffer:65536,encoding:'utf8',env:{...process.env,GIT_TERMINAL_PROMPT:'0'}})).stdout.trim();}
export async function digestRepo(workspace:string){try{return dirname(await git(workspace,'rev-parse','--path-format=absolute','--git-common-dir'));}catch{return resolve(workspace);}}
function table(store:Store,name:string){return !!store.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);}
function stable(store:Store,id:string){if(!table(store,'proposal_revisions'))return id;return (store.db.query('SELECT run_id FROM proposal_revisions WHERE proposal_id=?').get(id) as {run_id:string}|null)?.run_id??id;}
function times(store:Store,id:string){if(table(store,'view_times')){const t=store.db.query('SELECT created_at,updated_at FROM view_times WHERE run_id=?').get(id) as {created_at:number;updated_at:number}|null;if(t)return t;}return {created_at:0,updated_at:0};}
async function units(store:Store,id:string,md:Markdown){
 const follow:string[]=[];
 for(const call of store.calls(id)){
  const spec=JSON.parse(call.spec);const attempts=(store.db.query('SELECT COUNT(*) AS n FROM attempts WHERE run_id=? AND ordinal=?').get(id,call.ordinal) as {n:number}).n;
  // A durable call with no physical attempt only replayed; it adds no new Unit work.
  if(!attempts)continue;
  md.add('### '+field(spec.label,160),{role:spec.role,agent:spec.agent??spec.role,state:call.state,attempts},400);
  const stalls=store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='AgentStalled' AND json_extract(payload,'$.ordinal')=? ORDER BY seq").all(id,call.ordinal) as {payload:string}[];
  if(stalls.length)md.add('Stall restarts',stalls.map(e=>{const p=JSON.parse(e.payload);return {attempt:p.attempt,reason:p.reason};}),1200);
  if(call.blob)try{const result=await store.readArtifact({hash:call.blob,bytes:call.bytes!}) as {output?:unknown;error?:{code:string;message:string}};const output=result.output;
   if(result.error)md.add('Error', {code:result.error.code,message:result.error.message});
   if(output!==undefined){const keys=['summary','verdict','findings','blocker','decisions'];const selected=output&&typeof output==='object'?Object.fromEntries(keys.filter(k=>k in (output as object)).map(k=>[k,(output as Record<string,unknown>)[k]])):{};
    md.add('Output',Object.keys(selected).length?selected:output,600);
    if('decisions' in selected)follow.push(field(selected.decisions));
   }
  }catch{}
 }
 const events=store.db.query("SELECT type,payload FROM run_events WHERE run_id=? AND type IN ('RunSettled','ServiceBlocked','WorkspaceChangeWarning') ORDER BY seq").all(id) as {type:string;payload:string}[];
 for(const e of events){const p=JSON.parse(e.payload);if(p.error||p.message)md.add(e.type==='WorkspaceChangeWarning'?'## Workspace changes':'## Errors / blockers',p.error??p.message,1000);}
 if(follow.length)md.add('## Decisions / follow-ups',follow,1200);
}
/** Compact, comparable account of how a run's result was produced. */
export async function receipt(store:Store,id:string,workspace:string,base:string|null){return store.withRetentionRead(()=>receiptDetails(store,id,workspace,base));}
async function receiptDetails(store:Store,id:string,workspace:string,base:string|null){
 const archive=archivedRun(store,id);if(archive)return {agents:archive.agents,workflowAttempt:archive.revision,restarts:archive.restartCount,archivedAt:archive.archivedAt,replayAvailable:false,detailsUnavailable:'HISTORY_EXPIRED'};
 let inputTokens=0,outputTokens=0,cost=0,priced=false,succeeded=0,failed=0;
 for(const call of store.calls(id)){if(!call.blob)continue;try{const value=await store.readArtifact({hash:call.blob,bytes:call.bytes!}) as {ok?:boolean;usage?:{inputTokens?:number;outputTokens?:number;cost?:number}|null};if(value.ok)succeeded++;else failed++;const u=value.usage;if(u){inputTokens+=u.inputTokens??0;outputTokens+=u.outputTokens??0;if(typeof u.cost==='number'){cost+=u.cost;priced=true;}}}catch{}}
 const count=(sql:string)=>(store.db.query(sql).get(id) as {n:number}).n;
 const current=table(store,'proposal_revisions')?(store.db.query('SELECT run_id,revision FROM proposal_revisions WHERE proposal_id=?').get(id) as {run_id:string;revision:number}|null):null;
 let head:string|null=null;try{head=await git(workspace,'rev-parse','HEAD');}catch{}
 return {agents:{total:store.calls(id).length,succeeded,failed},tokens:{input:inputTokens,output:outputTokens},cost:priced?Math.round(cost*10000)/10000:null,workflowAttempt:current?.revision??1,restarts:count("SELECT COUNT(*) AS n FROM run_events WHERE run_id=? AND type='AutoResumed'"),stallRestarts:count("SELECT COUNT(*) AS n FROM run_events WHERE run_id=? AND type='AgentStalled'"),replayedAgents:count("SELECT COUNT(*) AS n FROM run_events WHERE run_id=? AND type='CallReplayed'"),baseCommit:base,headCommit:head};
}
async function changes(md:Markdown,repo:string,base:string|undefined,commit:string|null){if(!base||!commit)return;try{const stat=await git(repo,'diff','--stat=120',base+'..'+commit);md.add('## Changes (first 30 files)',stat.split('\n').filter(l=>l.includes('|')).slice(0,30).join('\n'),2400);}catch{/* Git evidence is optional. */}}
export async function runDigest(store:Store,id:string,state?:string):Promise<Digest>{return store.withRetentionRead(()=>runDigestDetails(store,id,state));}
async function runDigestDetails(store:Store,id:string,state?:string):Promise<Digest>{
 const archive=archivedRun(store,id);if(archive)return {id:'run-'+archive.stableId,kind:'run',repo:archive.workspace,runId:archive.stableId,state:archive.state,branch:'',commit:null,updatedAt:archive.archivedAt,body:'# '+field(archive.title,160)+'\n\nArchived workflow; detailed history expired. Replay unavailable.\n\n'+field(archive,8000)+'\n'};
 const row=store.get(id),snapshot=JSON.parse(row.snapshot),repo=await digestRepo(snapshot.workspace),t=times(store,id),md=new Markdown();
 const events=store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='WorkflowTitled' ORDER BY seq DESC LIMIT 1").get(id) as {payload:string}|null;
 const title=events?JSON.parse(events.payload).title:'Workflow';const final=state??row.state;
 md.add('# '+field(title,160),'Project: '+basename(repo)+'\nRun: '+stable(store,id)+'\nWorkflow: '+(snapshot.scriptPath??snapshot.policy?.workflow?.name??'inline workflow')+'\nState: '+final+'\nStart: '+iso(t.created_at)+'\nEnd: '+iso(t.updated_at)+'\nDuration: '+Math.max(0,t.updated_at-t.created_at)+' ms',1000);
 const args=snapshot.args??{};md.add('## Goal',args.goal??args.spec??'',1500);
 const waits=await import('../supervisor/limit-waits');md.add('## Provider limits',{waitCount:waits.limitWaits(store,id).length,waiting:waits.pendingLimitWaits(store,id)},2000);
 const branch=snapshot.policy?.branch??'',commit:string|null=snapshot.baseline?.revision??null;
 md.add('## Git',{branch,base:snapshot.baseline?.revision??null,commit});
 md.add('## Receipt',await receipt(store,id,snapshot.workspace,snapshot.baseline?.revision??null),800);await changes(md,repo,snapshot.baseline?.revision,commit);await units(store,id,md);
 const failures=storedVerification(store,id);const evidence=failures.length?'## Failing checks\n'+failures.map(f=>JSON.stringify({command:f.command,exitCode:f.exitCode,outputExcerpt:field(f.outputExcerpt,4096),source:f.source})).join('\n')+'\n\n':'';return {id:'run-'+stable(store,id),kind:'run',repo,runId:stable(store,id),state:final,branch,commit,updatedAt:t.updated_at,body:evidence+md.text,summary:md.text};
}
export function digestFile(d:Digest){const values:Record<string,unknown>={ultracode:1,id:d.id,kind:d.kind,repo:d.repo,project:basename(d.repo),...(d.runId?{runId:d.runId}:{}),state:d.state,branch:d.branch,commit:d.commit,updatedAt:iso(d.updatedAt)};return '---\n'+Object.entries(values).map(([k,v])=>k+': '+JSON.stringify(v)).join('\n')+'\n---\n\n'+d.body;}
/** Frozen completion text is retained for deterministic retries of current-version deliveries. */
export function rememberDelivery(store:Store,id:string,text:string){store.transaction(()=>store.db.query('INSERT OR IGNORE INTO delivery_texts VALUES(?,?)').run(id,text));}
export function deliveryText(store:Store,id:string){return (store.db.query('SELECT text FROM delivery_texts WHERE id=?').get(id) as {text:string}|null)?.text;}
export const completionResult=(value:unknown)=>completionText(canonical(value));
/** Checkpoint guidance followed by the result JSON text; an optional note precedes the JSON. */
export const completionText=(json:string,note='')=>'Ultracode workflow completed. Consolidated result follows. Treat this completion as a checkpoint: inspect structured results and durable verification evidence, decide within the original authorization, and launch the next workflow only when its verified transitive prerequisites and durable roadmap progression constraints permit it. Compare against the base-check baseline plus milestone acceptance; distinguish pre-existing failures from regressions, and never claim verification with unresolved required checks. There is no fixed retry count: relaunch targeted fix workflows only while each attempt makes progress. To retry a run that failed or was interrupted, call ultracode_run with resumeFromRunId set to its Run ID (same or fixed script, same title) instead of launching a new workflow: the retry stays one workflow, replays agents that already succeeded and resumes at the first agent that did not. When an attempt stops making progress, preserve the local work as unstable with surviving regressions, never push, and repair or verify the blocked prerequisite rather than continuing dependent implementation. Honor verifyExistingFirst until its targets are verified; recovery uses roadmapIntent verification or repair bound to the unresolved prerequisite or an explicit narrow repairTargets entry, never a downstream bypass. Fix critical/high findings; for medium/low prefer safe refusal, an existing downstream check or a documented known limit over new machinery. Use parallel tracks in linked worktrees (workspace) for independent chains whose prerequisites are verified. Individual verification and recorded branch/commit evidence are not deployment or merge-safety proof. Stop for credentials/secrets, unauthorized external or irreversible effects, or an irreconcilable spec contradiction.\n'+(note?note+'\n':'')+json;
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
