import {test,expect} from 'bun:test';
import {mkdtemp,rm,readFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../../src/storage/store';
import {Controller} from '../../src/supervisor/controller';
import {ControlService} from '../../src/control/service';
import {deliveryText,flushDigests} from '../../src/storage/digests';
import {resourceSignalText,resourceSignalsOption} from '../../src/host/resources';
import {recordProblem,storedProblems,problemNotice,problemReportsOption,PROBLEM_TOOL} from '../../src/storage/problems';
import {toolDenied} from '../../src/agents/profiles';
import {resolvePluginOptions} from '../../src/host/configuration';
import {FakeAdapter} from '../../src/runtime/fake-adapter';
// Required properties only, one element per array (same shape as the reference corpus fixture).
function minimalValue(schema:any):any{
 if(schema===true||schema===undefined)return null;if(Object.hasOwn(schema,'const'))return schema.const;if(schema.enum)return schema.enum[0];
 const type=Array.isArray(schema.type)?schema.type[0]:schema.type;
 if(type==='object')return Object.fromEntries((schema.required??[]).map((key:string)=>[key,minimalValue(schema.properties?.[key]??true)]));
 if(type==='array')return [minimalValue(schema.items??true)];
 return type==='string'?'x':type==='boolean'?true:type==='number'||type==='integer'?0:null;
}

test('resource signal is coarse, names the stall window and mentions tool calls only past half the limit',()=>{
 const base={stallMs:600000,toolCalls:0,maxToolCalls:3000};
 expect(resourceSignalText({...base,elapsedMs:0})).toContain('less than 10 minutes');
 // Steps keep the system text stable between turns, so provider prompt caches survive.
 expect(resourceSignalText({...base,elapsedMs:11*60000})).toBe(resourceSignalText({...base,elapsedMs:19*60000}));
 expect(resourceSignalText({...base,elapsedMs:25*60000})).toContain('about 20 minutes');
 expect(resourceSignalText({...base,elapsedMs:100*60000})).toContain('about 90 minutes');
 expect(resourceSignalText({...base,elapsedMs:0})).toContain('after 10 minutes with no output');
 expect(resourceSignalText({...base,elapsedMs:0,toolCalls:1499})).not.toContain('tool calls');
 expect(resourceSignalText({...base,elapsedMs:0,toolCalls:2400})).toContain('about 80% of your 3000 tool calls');
 expect(resourceSignalText({...base,elapsedMs:0,toolCalls:9000,maxToolCalls:0})).not.toContain('tool calls');
 expect(resourceSignalText({...base,elapsedMs:0})).not.toMatch(/IMPORTANT|MUST|CRITICAL/);
});
test('signal and report options are booleans defaulting to true and validated at startup',async()=>{
 expect(resourceSignalsOption(undefined)).toBe(true);expect(resourceSignalsOption(false)).toBe(false);expect(()=>resourceSignalsOption('no')).toThrow('RESOURCE_SIGNALS_BOOLEAN');
 expect(problemReportsOption(undefined)).toBe(true);expect(problemReportsOption(false)).toBe(false);expect(()=>problemReportsOption(0)).toThrow('PROBLEM_REPORTS_BOOLEAN');
 const root=await mkdtemp(join(tmpdir(),'uc-signal-options-')),previous=process.env.OPENCODE_CONFIG_DIR;
 try{await mkdir(join(root,'.git'));process.env.OPENCODE_CONFIG_DIR=join(root,'global');const context=(options:Record<string,unknown>)=>({options,location:{directory:root}} as never);
  await expect(resolvePluginOptions(context({resourceSignals:'false'}))).rejects.toThrow('RESOURCE_SIGNALS_BOOLEAN');
  await expect(resolvePluginOptions(context({problemReports:1}))).rejects.toThrow('PROBLEM_REPORTS_BOOLEAN');
  expect((await resolvePluginOptions(context({resourceSignals:false,problemReports:false}))).options).toMatchObject({resourceSignals:false,problemReports:false});
 }finally{if(previous===undefined)delete process.env.OPENCODE_CONFIG_DIR;else process.env.OPENCODE_CONFIG_DIR=previous;await rm(root,{recursive:true,force:true});}
});
test('the problem tool is not caught by the universal Ultracode-tool deny',()=>{for(const role of ['reader','writer','reviewer','verifier'])expect(toolDenied(role,PROBLEM_TOOL)).toBe(false);});
async function fixture(fn:(store:Store)=>Promise<void>){
 const root=await mkdtemp(join(tmpdir(),'uc-problems-'));const store=await Store.open(root,join(root,'data'));store.acquire();
 store.transaction(()=>{store.db.query('INSERT INTO runs(id,identity,snapshot,state) VALUES(?,?,?,?)').run('r','h',JSON.stringify({workspace:root,policy:{},args:{},baseline:{}}),'succeeded');store.db.query("INSERT INTO host_calls VALUES('r',3,'h3','{}','a3','ses_child','i','released',NULL,NULL,NULL,1)").run();store.db.query("INSERT INTO attempts VALUES('a3','r',3,'ses_child','i','released',1,1)").run();});
 try{await fn(store);}finally{await flushDigests(store);store.release();store.close();await rm(root,{recursive:true,force:true});}
}
test('owned agents record bounded problem reports that reach the completion and inspect; other sessions are refused',()=>fixture(async store=>{
 expect(()=>recordProblem(store,'ses_lead',{kind:'tool',summary:'x'})).toThrow('PROBLEM_REPORT_UNOWNED');
 expect(()=>recordProblem(store,'ses_child',{kind:'weather',summary:'x'})).toThrow('PROBLEM_REPORT_INVALID');
 expect(()=>recordProblem(store,'ses_child',{kind:'tool',summary:'  '})).toThrow('PROBLEM_REPORT_INVALID');
 expect(recordProblem(store,'ses_child',{kind:'credentials',summary:'DATABASE_URL is rejected by the test database','detail':'psql: password authentication failed'+'x'.repeat(5000)})).toContain('Problem recorded');
 const [report]=storedProblems(store,'r');expect(report).toMatchObject({kind:'credentials',source:'agent-3'});expect(report!.detail!.length).toBe(2000);
 for(let i=1;i<50;i++)recordProblem(store,'ses_child',{kind:'other',summary:'repeat '+i});
 expect(recordProblem(store,'ses_child',{kind:'other',summary:'one too many'})).toContain('was not recorded');expect(storedProblems(store,'r')).toHaveLength(50);
 await new Controller(store,{} as never).prepareDelivery('r',{ok:true},'succeeded');
 const row=store.db.query('SELECT id FROM completion_deliveries WHERE run_id=?').get('r') as {id:string};const text=deliveryText(store,row.id)!;
 expect(text).toContain('## Problems reported by agents');expect(text).toContain('agent-3 (credentials): DATABASE_URL is rejected');expect(text).toContain('42 more; inspect problemReports');
 const inspected=await new ControlService(store,{} as never).inspect('r') as {problemReports:unknown[]};expect(inspected.problemReports).toHaveLength(50);
 expect(problemNotice([])).toBe('');
}));
async function runFeatureFactory(review:string|null|undefined,outputs:(label:string)=>unknown=()=>undefined){
 const source=await readFile(new URL('../../workflows/catalog/feature-factory.js',import.meta.url),'utf8');
 const workflows=await Promise.all(['prd-decompose','deep-code-review'].map(async name=>({name,source:await readFile(new URL('../../workflows/catalog/'+name+'.js',import.meta.url),'utf8')})));
 const labels:string[]=[],prompts:Record<string,string>={};
 const adapter=new FakeAdapter(async spec=>{labels.push(spec.label);prompts[spec.label]=spec.prompt;return {ok:true,output:outputs(spec.label)??(spec.outputSchema===undefined?'fixture':minimalValue(spec.outputSchema)),usage:null};});
 const root=await mkdtemp(join(tmpdir(),'uc-ff-review-')),store=await Store.open(root,join(root,'data'));store.acquire();
 try{const controller=new Controller(store,{create:(p,s)=>adapter.create(p.spec,p.attemptId,s),async reconcile(){return {status:'unknown'};}});
  const id=await controller.propose({source,args:{prd:'docs/prd.md',codebase:'src/',...(review===undefined?{}:{review})},workspace:root,origin:'ff',policy:{workflows},models:{},baseline:null});controller.approve(id,store.get(id).identity);
  const outcome=await controller.execute(id,store.get(id).identity,null);return {outcome,labels,prompts,value:outcome.value as Record<string,unknown>};
 }finally{store.close();await rm(root,{recursive:true,force:true});}
}
test('feature-factory review modes: per-module by default, one final review, or none; invalid modes are refused',async()=>{
 // The minimal fixture plans one module, so per-module and final each run one review scope agent.
 const perModule=await runFeatureFactory(undefined),final=await runFeatureFactory('final'),none=await runFeatureFactory('none');
 for(const run of [perModule,final,none])expect(run.outcome.state,String(run.outcome.error)).toBe('succeeded');
 expect(perModule.value.review).toBe('per-module');expect(final.value.review).toBe('final');expect(none.value.review).toBe('none');
 expect(perModule.labels.filter(l=>l==='scope')).toHaveLength(1);expect(final.labels.filter(l=>l==='scope')).toHaveLength(1);expect(none.labels).not.toContain('scope');
 expect(none.labels).toContain('verify');
 for(const invalid of ['sometimes','',null]){const bad=await runFeatureFactory(invalid);expect(bad.value.error).toContain('args.review');expect(bad.labels).toEqual([]);}
},120000);
// Regression: plain prefixes crossed path segments (src/app claimed src/application) and unmatched findings went to the first module.
test('feature-factory final review assigns findings by directory boundary or glob and reports the rest',async()=>{
 const finding=(file:string,line:number)=>({title:'Defect in '+file,file,line,severity:'high',evidence:'e',failureScenario:'f'});
 const files=['src/app/a.ts','src/application/x.ts','lib/b.ts','lib/nested/c.ts'];
 const run=await runFeatureFactory('final',label=>{
  if(label==='plan')return {modules:[{name:'app',ticketIds:['x'],fileAreas:['src/app'],isFoundation:true},{name:'lib',ticketIds:['x'],fileAreas:['lib/*.ts'],isFoundation:false}]};
  if(label==='scope')return {diffCommand:'git diff',files,summary:'s'};
  if(label==='review:correctness')return {findings:files.map((file,i)=>finding(file,i*10))};
  if(label.startsWith('review:'))return {findings:[]};
  if(label.startsWith('verify:'))return {refuted:false,reasoning:'holds'};
 });
 expect(run.outcome.state,String(run.outcome.error)).toBe('succeeded');
 expect(run.prompts['repair:app']).toContain('src/app/a.ts');expect(run.prompts['repair:app']).not.toContain('src/application/x.ts');
 expect(run.prompts['repair:lib']).toContain('lib/b.ts');expect(run.prompts['repair:lib']).not.toContain('lib/nested/c.ts');
 expect((run.value.unassignedFindings as {file:string}[]).map(f=>f.file).sort()).toEqual(['lib/nested/c.ts','src/application/x.ts']);
 expect(String(run.value.notes)).toContain('2 confirmed review finding(s) are outside');
},120000);
