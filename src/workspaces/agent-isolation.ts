import {mkdir,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import type {Store} from '../storage/store';
import type {Prepared} from '../supervisor/controller';
import {git} from './git';
import {cleanupWorktree} from './git';
import {copyWorktreeIncludes} from './worktree-include';
export interface Isolation {copied?:string[];workspace:string;branch:string;base:string;state:'active'|'removed'|'retained';reason?:string}
export function isolations(store:Store,runId:string):Isolation[]{return (store.db.query('SELECT payload FROM agent_worktrees WHERE run_id=? ORDER BY ordinal').all(runId) as {payload:string}[]).map(r=>JSON.parse(r.payload));}
export function isolationTable(store:Store){store.db.exec('CREATE TABLE IF NOT EXISTS agent_worktrees(run_id TEXT NOT NULL,ordinal INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(run_id,ordinal))');}
export class AgentIsolation {
 constructor(private store:Store,private repo:string){isolationTable(store);}
 async prepare(p:Prepared):Promise<Isolation>{
  this.store.assertOwner();const row=this.store.db.query('SELECT payload FROM agent_worktrees WHERE run_id=? AND ordinal=?').get(p.runId,p.ordinal) as {payload:string}|null;
  let record:Isolation;if(row)record=JSON.parse(row.payload);else{
   const base=await git(this.repo,'rev-parse','--verify','HEAD^{commit}');const name='agent-'+p.runId+'-'+p.ordinal;
   record={workspace:join(this.store.root,'agent-worktrees',name),branch:'ultracode/'+name,base,state:'active'};
   this.store.transaction(()=>this.store.db.query('INSERT INTO agent_worktrees VALUES(?,?,?)').run(p.runId,p.ordinal,JSON.stringify(record)));
  }
  if(record.state!=='active')return record;
  try{await realpath(record.workspace);}catch{
   await mkdir(join(record.workspace,'..'),{recursive:true,mode:0o700});
   let branch=false;try{await git(this.repo,'rev-parse','--verify','refs/heads/'+record.branch);branch=true;}catch{}
   this.store.assertOwner();await git(this.repo,'worktree','add',...(branch?[]:['-b',record.branch]),record.workspace,branch?record.branch:record.base);
  }
  // Reuse only the recorded branch in the same repository, never an arbitrary existing directory.
  if(await git(record.workspace,'branch','--show-current')!==record.branch)throw Error('ISOLATION_BRANCH_CHANGED');
  if(await realpath(await git(record.workspace,'rev-parse','--path-format=absolute','--git-common-dir'))!==await realpath(await git(this.repo,'rev-parse','--path-format=absolute','--git-common-dir')))throw Error('ISOLATION_REPOSITORY_CHANGED');
  const copied=await copyWorktreeIncludes(this.repo,record.workspace);record.copied=[...new Set([...(record.copied??[]),...copied])].sort();
  this.store.transaction(()=>this.store.db.query('UPDATE agent_worktrees SET payload=? WHERE run_id=? AND ordinal=?').run(JSON.stringify(record),p.runId,p.ordinal));
  return record;
 }
 async settle(runId:string){for(const record of isolations(this.store,runId)){if(record.state!=='active')continue;try{await cleanupWorktree(this.repo,record,this.store.root);record.state='removed';}catch(error){record.state='retained';record.reason=String(error);}this.store.transaction(()=>this.store.db.query("UPDATE agent_worktrees SET payload=? WHERE run_id=? AND json_extract(payload,'$.workspace')=?").run(JSON.stringify(record),runId,record.workspace));}}
}
