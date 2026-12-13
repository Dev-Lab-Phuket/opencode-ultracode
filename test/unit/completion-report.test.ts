import {test,expect} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../../src/storage/store';
import {Controller} from '../../src/supervisor/controller';
import {ControlService} from '../../src/control/service';
import {deliveryText,flushDigests,runDigest} from '../../src/storage/digests';
import {completionResultChars,failingChecks,promptNotice,promptWarningChars,resultPreview} from '../../src/storage/completion';
import {canonical} from '../../src/contracts/json';
async function fixture(fn:(store:Store)=>Promise<void>){
 const root=await mkdtemp(join(tmpdir(),'uc-completion-'));const store=await Store.open(root,join(root,'data'));store.acquire();
 store.transaction(()=>store.db.query('INSERT INTO runs(id,identity,snapshot,state) VALUES(?,?,?,?)').run('r','h',JSON.stringify({workspace:root,policy:{},args:{goal:'Compact report'},baseline:{}}),'succeeded'));
 try{await fn(store);}finally{await flushDigests(store);store.release();store.close();await rm(root,{recursive:true,force:true});}
}
const text=(store:Store)=>{const row=store.db.query('SELECT id FROM completion_deliveries WHERE run_id=?').get('r') as {id:string};return deliveryText(store,row.id)!;};
test('small results are delivered whole and unchanged',()=>fixture(async store=>{
 const value={status:'done',summary:'all good'};await new Controller(store,{} as never).prepareDelivery('r',value,'succeeded');
 const delivered=text(store);expect(delivered.endsWith('\n'+canonical(value))).toBe(true);expect(delivered).not.toContain('Result shortened');expect(delivered).not.toContain('Report detail omitted');
}));
test('delivery discloses clipped fields and cap drops once, with critical warnings before optional detail',()=>fixture(async store=>{
 const omitted='Report detail omitted; use ultracode_control inspect for the full result.';
 const row=JSON.parse(store.get('r').snapshot);row.args.goal='x'.repeat(1600);store.db.query('UPDATE runs SET snapshot=? WHERE id=?').run(JSON.stringify(row),'r');
 expect((await runDigest(store,'r')).summary).toContain(omitted);
 row.args.goal='short goal';store.db.query('UPDATE runs SET snapshot=? WHERE id=?').run(JSON.stringify(row),'r');
 const common=await store.artifact('r',{ok:true,output:'x'.repeat(570)}),last=await store.artifact('r',{ok:true,output:'last optional output '+ 'y'.repeat(540)});
 store.transaction(()=>{for(let i=1;i<=15;i++){const ref=i===15?last:common;store.db.query("INSERT INTO host_calls VALUES('r',?,?,?,?,'s','i','released',?,?,NULL,1)").run(i,'h'+i,JSON.stringify({label:'detail-'+i,role:'reader'}),'a'+i,ref.hash,ref.bytes);store.db.query("INSERT INTO attempts VALUES(?,'r',?,'s','i','released',1,1)").run('a'+i,i);}store.event('r','WorkspaceChangeWarning',{message:'Inspect partially applied changes'});});
 await new Controller(store,{} as never).prepareDelivery('r',{ok:true},'succeeded');const report=text(store),digest=await runDigest(store,'r');
 expect(report.split(omitted)).toHaveLength(2);expect(digest.summary!.length).toBeLessThanOrEqual(8500);expect(report).not.toContain('last optional output');
 expect(report).toContain('Inspect partially applied changes');expect(report.indexOf('Inspect partially applied changes')).toBeLessThan(report.indexOf('### detail-1'));
}));
test('completion timing measures a real run and ignores the last view refresh',()=>fixture(async store=>{
 const root=store.project;let finalized=0;
 const service=new ControlService(store,{
  async propose(c){const id=await c.propose({source:'return await agent("measure",{agentType:"reader"});',args:null,workspace:root,origin:'lead',policy:{},models:{reader:'fake'},baseline:null});return {id,identity:store.get(id).identity,baseline:null};},
  async adapter(){return {async create(){return {result:(async()=>{await Bun.sleep(40);finalized=Date.now();return {ok:true as const,output:'done',usage:null};})(),async interrupt(){return 'confirmed' as const;}};},async reconcile(){return {status:'unknown' as const};},async interruptPrepared(){return 'confirmed' as const;}};},
  delivery(){return {async send(){},async inspect(){return 'accepted';}};},async baseline(){return null;}});
 await service.run({source:'return 1;',origin:'lead'});const run=service.runs().find(r=>r.id!=='r')!;const id=run.physicalId;await service.wait(id);
 const timing=store.db.query('SELECT v.created_at,r.settled_at FROM view_times v JOIN retention_runs r USING(run_id) WHERE run_id=?').get(id) as {created_at:number;settled_at:number};
 const delivered=(store.db.query('SELECT t.text FROM delivery_texts t JOIN completion_deliveries d ON d.id=t.id WHERE d.run_id=?').get(id) as {text:string}).text;
 const end=Date.parse(delivered.match(/^End: (.+)$/m)![1]!);expect(end).toBeGreaterThanOrEqual(finalized);expect(end).toBeLessThanOrEqual(timing.settled_at);expect(end-timing.created_at).toBeGreaterThanOrEqual(30);
 expect(delivered).toContain('Start: '+new Date(timing.created_at).toISOString());expect(delivered).toContain('Duration: '+(end-timing.created_at)+' ms');
 store.db.query('UPDATE view_times SET updated_at=? WHERE run_id=?').run(timing.settled_at+10000,id);
 expect((await runDigest(store,id)).body).toContain('End: '+new Date(timing.settled_at).toISOString()+'\nDuration: '+(timing.settled_at-timing.created_at)+' ms');
 expect((await runDigest(store,'r')).body).not.toMatch(/^(Start|End|Duration):/m);
}));
test('failed workflows include the short in-place retry instruction',()=>fixture(async store=>{
 await new Controller(store,{} as never).prepareDelivery('r',{error:'failure'},'failed');
 expect(text(store)).toContain('before the next step. To retry, call ultracode_run with resumeFromRunId set to this run ID; succeeded agents replay.\n');
}));
test('large results and repeated failing checks are bounded in the report while inspect keeps everything',()=>fixture(async store=>{
 const checks=Array.from({length:30},(_,i)=>({command:'bun test '+(i%3),exitCode:1,outputExcerpt:'failure '+i+' '+'x'.repeat(3000)}));
 const value={status:'unstable',summary:'needs work',report:'y'.repeat(60000),checks};
 await new Controller(store,{} as never).prepareDelivery('r',value,'succeeded');
 const delivered=text(store);
 expect(delivered.length).toBeLessThan(25000);
 expect(delivered).toContain('Result shortened from');expect(delivered).toContain('resultOffset');expect(delivered).toContain('"summary":"needs work"');
 // Three distinct commands: only the latest receipt of each is shown, with the remainder counted.
 const section=delivered.slice(delivered.indexOf('## Failing checks'),delivered.indexOf('\n\n',delivered.indexOf('## Failing checks')));
 expect(section.split('\n').filter(l=>l.startsWith('{')).length).toBe(3);expect(section).toContain('failure 29');expect(section).toContain('27 older or repeated receipts omitted');
 const json=delivered.slice(delivered.lastIndexOf('\n')+1);expect(()=>JSON.parse(json)).not.toThrow();
 const service=new ControlService(store,{} as never);
 const first=await service.inspect('r') as {result:{text:string;truncated:boolean;nextOffset?:number;total?:number};verificationFailures:unknown[]};
 expect(first.verificationFailures.length).toBe(30);expect(first.result.truncated).toBe(true);expect(first.result.nextOffset).toBe(16384);
 let full=first.result.text,offset=first.result.nextOffset;while(offset!==undefined){const page=await service.inspect('r',false,offset) as typeof first;
  // Later pages carry only run status and the page itself, never the repeated agents, events or checks.
  expect(Object.keys(page).sort()).toEqual(['result','run']);expect(JSON.stringify(page).length).toBeLessThan(16384+2000);
  full+=page.result.text;offset=page.result.nextOffset;}
 expect(full.length).toBe(first.result.total!);expect(JSON.parse(full).result.report).toBe(value.report);
 await expect(service.inspect('r',false,-1)).rejects.toThrow('RESULT_OFFSET');
}));
test('reports name agents whose prompts exceed the threshold, skip replayed calls and honour 0',()=>fixture(async store=>{
 const call=(ordinal:number,label:string,chars:number,ran:boolean)=>store.transaction(()=>{store.db.query("INSERT INTO host_calls VALUES('r',?,?,?,?,'s','i','released',NULL,NULL,NULL,1)").run(ordinal,'h'+ordinal,JSON.stringify({label,role:'writer',prompt:'p'.repeat(chars)}),'a'+ordinal);if(ran)store.db.query("INSERT INTO attempts VALUES(?,'r',?,'s','i','released',1,1)").run('a'+ordinal,ordinal);});
 call(1,'impl:big',52000,true);call(2,'review',4000,true);call(3,'replayed:big',90000,false);
 await new Controller(store,{} as never).prepareDelivery('r',{ok:true},'succeeded');
 const delivered=text(store);expect(delivered).toContain('## Large agent prompts');expect(delivered).toContain('1 of 2 agent prompts exceeded 20000 characters: impl:big (52000)');expect(delivered).not.toContain('replayed:big');expect(delivered).toContain('brief file');
 store.db.exec('DELETE FROM completion_deliveries');store.promptWarningChars=0;await new Controller(store,{} as never).prepareDelivery('r',{ok:true},'succeeded');expect(text(store)).not.toContain('Large agent prompts');
}));
test('promptWarningChars validates its range',()=>{expect(promptWarningChars(undefined)).toBe(20000);expect(promptWarningChars(0)).toBe(0);for(const bad of [-1,1.5,'20000',20_000_000])expect(()=>promptWarningChars(bad)).toThrow('PROMPT_WARNING_CHARS');expect(promptNotice([{label:'a',chars:10}],5)).toContain('1 of 1');expect(promptNotice([{label:'a',chars:10}],0)).toBe('');});
test('completionResultChars validates its range and bounds the preview',()=>{
 expect(completionResultChars(undefined)).toBe(8000);expect(completionResultChars(2000)).toBe(2000);
 for(const bad of [0,999,1.5,'8000',2_000_000])expect(()=>completionResultChars(bad)).toThrow('COMPLETION_RESULT_CHARS');
 const preview=resultPreview({items:Array.from({length:500},(_,i)=>({id:i,text:'z'.repeat(400)}))},2000);
 expect(preview.truncated).toBe(true);expect(preview.text.length).toBeLessThanOrEqual(2000);expect(()=>JSON.parse(preview.text)).not.toThrow();
 expect(failingChecks([])).toBe('');
});
