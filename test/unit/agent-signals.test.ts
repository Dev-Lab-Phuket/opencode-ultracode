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
const requirement='Show the approved greeting';
const row=(name:string,...fileAreas:string[])=>({name,fileAreas,isFoundation:false,notes:`Implement ${name}`});
const plan={baseSha:'a'.repeat(40),smallestPath:'Show one greeting',reuses:['existing view'],newModulesOrState:[],exclusions:['No themes; use defaults'],
 acceptanceCriteria:[{requirement,specRef:'docs/prd.md:3'}],modules:[row('app','src/app')],estimate:{application:1,test:0,generated:0}};
async function runCatalog(name:string,args:Record<string,unknown>,outputs:(label:string)=>unknown=()=>undefined,budget?:number,
 {children={},spendAt}:{children?:Record<string,string>;spendAt?:string}={}){
 const load=(name:string)=>readFile(new URL('../../workflows/catalog/'+name+'.js',import.meta.url),'utf8');
 const source=await load(name),workflows=await Promise.all([...new Set(['prd-decompose','deep-code-review',...Object.keys(children)])]
  .map(async name=>({name,source:children[name]??await load(name)})));
 const labels:string[]=[],prompts:Record<string,string>={},roles:Record<string,string>={};
 const adapter=new FakeAdapter(async spec=>{labels.push(spec.label);prompts[spec.label]=spec.prompt;roles[spec.label]=spec.role;
  const fallback=spec.label.startsWith('build:')?{status:'done',summary:'built',decisionsNeeded:[]}:spec.outputSchema===undefined?'fixture':minimalValue(spec.outputSchema);
  const output=outputs(spec.label);
  const usage=spec.label===spendAt&&budget?{inputTokens:budget}:null;
  return output===null?{ok:false,error:{code:'FIXTURE_UNAVAILABLE',message:'Unavailable',retryable:false,outcomeCertainty:'known_terminal'},usage}
   :{ok:true,output:output??fallback,usage};});
 const root=await mkdtemp(join(tmpdir(),'uc-ff-review-')),store=await Store.open(root,join(root,'data'));store.acquire();
 try{const controller=new Controller(store,{create:(p,s)=>adapter.create(p.spec,p.attemptId,s),async reconcile(){return {status:'unknown'};}});
  const id=await controller.propose({source,args:JSON.parse(JSON.stringify(args)),workspace:root,origin:'ff',policy:{workflows,...(budget?{budget}:{})},models:{},baseline:null});controller.approve(id,store.get(id).identity);
  const outcome=await controller.execute(id,store.get(id).identity,null);return {outcome,labels,prompts,roles,value:outcome.value as Record<string,unknown>};
 }finally{store.close();await rm(root,{recursive:true,force:true});}
}
const build=(args:Record<string,unknown>={},outputs?:(label:string)=>unknown)=>runCatalog('feature-factory',{stage:'build',approvedPlan:plan,sizeReceipt:false,...args},outputs);
const buildCalls=(labels:string[])=>labels.filter(l=>l.startsWith('build:')||l.startsWith('repair:')||l==='write-doc');
test('feature-factory defaults to a read-only plan; trimmed approval builds exactly those rows without replanning',async()=>{
 const proposedPlan={...plan,modules:[...plan.modules,row('optional','lib')]};
 const planned=await runCatalog('feature-factory',{prd:'docs/prd.md',out:'forbidden.md'},label=>label==='plan'?{proposedPlan,decisionsNeeded:[]}:undefined);
 expect(planned.outcome.state,String(planned.outcome.error)).toBe('succeeded');
 expect(planned.value).toEqual({status:'needs_plan_decision',proposedPlan,decisionsNeeded:[]});
 expect(planned.labels).toContain('lens:stories');expect(planned.roles.plan).toBe('reader');expect(buildCalls(planned.labels)).toEqual([]);
 const trimmed=await build({approvedPlan:{...proposedPlan,modules:[proposedPlan.modules[0]]},review:'none'});
 expect(trimmed.value.status).toBe('complete');expect(trimmed.labels).toEqual(['build:app','verify']);
 expect(trimmed.prompts['build:app']).toContain(requirement);expect(trimmed.prompts['build:app']).not.toContain('optional');
},120000);
test('feature-factory accepts a routine charter with ownership rows and checks',async()=>{
 const run=await build({approvedPlan:{modules:[{name:'app',fileAreas:['src/app']}],checks:['bun test test/app.test.ts']},review:'none'});
 expect(run.value.status).toBe('complete');expect(run.labels).toEqual(['build:app','verify']);
 expect(run.prompts['build:app']).toContain('bun test test/app.test.ts');expect(run.value).not.toHaveProperty('sizeReceipt');
});
test('feature-factory rejects missing, malformed, or overlapping approvals before agents start',async()=>{
 for(const approvedPlan of [undefined,{modules:[row('app','src/app')]},{modules:plan.modules,acceptanceCriteria:plan.acceptanceCriteria},
  {...plan,modules:[row('app','src'),row('lib','src/lib')]}]){
  const bad=await build({approvedPlan});expect(bad.value).toMatchObject({status:'error',error:expect.stringContaining('args.approvedPlan')});expect(bad.labels).toEqual([]);
 }
},120000);
test('feature-factory review modes: per-module by default, one final review, or none; invalid modes are refused',async()=>{
 // The minimal fixture plans one module, so per-module and final each run one review scope agent.
 const perModule=await build(),final=await build({review:'final'}),none=await build({review:'none'});
 for(const run of [perModule,final,none])expect(run.outcome.state,String(run.outcome.error)).toBe('succeeded');
 expect(perModule.value.review).toBe('per-module');expect(final.value.review).toBe('final');expect(none.value.review).toBe('none');
 expect(perModule.labels.filter(l=>l==='scope')).toHaveLength(1);expect(final.labels.filter(l=>l==='scope')).toHaveLength(1);expect(none.labels).not.toContain('scope');
 expect(none.labels).toContain('verify');
 for(const review of ['sometimes','',null]){const bad=await build({review});expect(bad.value.error).toContain('args.review');expect(bad.labels).toEqual([]);}
},120000);
const finding=(file:string,severity='low')=>({title:'Defect in '+file,file,line:10,severity,evidence:'wrong return',failureScenario:'empty greeting'});
const request={summary:'Choose a theme',evidence:'src/app/a.ts:10 — no theme in spec',recommend:'replan',blocks:false};
test('feature-factory repairs verified owner-local violations only; reports other decisions and unresolved findings',async()=>{
 const files=['src/app/a.ts','src/app/high.ts','src/app/refuted.ts','src/app/unknown.ts','src/application/x.ts','src/app/wide.ts'];
 const run=await build({review:'final'},label=>{
  if(label==='scope')return {diffCommand:'git diff',files,summary:'s'};
  if(label==='review:correctness')return {findings:files.map(file=>finding(file,file.endsWith('high.ts')?'high':'low'))};
  if(label.startsWith('review:'))return {findings:[]};
  if(label==='verify:unknown.ts')return {refuted:null,reasoning:'need evidence',inContract:false,recommend:'replan'};
  if(label==='verify:high.ts')return {refuted:false,reasoning:'holds but unrelated',inContract:false,recommend:'decline'};
  if(label.startsWith('verify:'))return {refuted:label==='verify:refuted.ts',reasoning:'checked actual code',inContract:true,recommend:'fix',requirement,
   fixPaths:[files.find(p=>p.endsWith('/'+label.slice(7))),...(label==='verify:wide.ts'?['lib/other.ts']:[])]};
  if(label==='build:app'||label.startsWith('repair:'))return {status:'done',summary:'built',decisionsNeeded:[request]};
 });
 expect(run.outcome.state,String(run.outcome.error)).toBe('succeeded');expect(run.value.status).toBe('partial');
 expect(run.labels.filter(l=>l.startsWith('repair:'))).toEqual(['repair:app']);
 expect(run.prompts['repair:app']).toContain('Defect in src/app/a.ts');
 for(const file of files.slice(1))expect(run.prompts['repair:app']).not.toContain(file);
 expect(run.value.unresolvedFindings).toMatchObject([{file:'src/app/unknown.ts'}]);
 const decisions=run.value.decisionsNeeded as {summary:string}[];
 expect(decisions.filter(d=>d.summary===request.summary)).toEqual([request]);
 expect(decisions.find(d=>d.summary==='Defect in src/app/high.ts')).toMatchObject({recommend:'decline',evidence:'src/app/high.ts:10 — empty greeting',blocks:false});
 expect(decisions.some(d=>d.summary.includes('refuted.ts'))).toBe(false);
},120000);
const size={head:plan.baseSha,diffHash:'b'.repeat(40),persistenceOrCoordination:'none',rawPathCount:5,rawAdded:13,
 paths:[{path:'src/app/a.ts',kind:'application',added:8},{path:'fixture.png',kind:'binary',added:0},
  {path:'test/generated.ts',kind:'generated',added:3},{path:'test/app.ts',kind:'test',added:2},{path:'LICENSE',kind:'application',added:0}]};
test('feature-factory measures size by default; an overrun never fails a verified run',async()=>{
 const run=await runCatalog('feature-factory',{stage:'build',approvedPlan:plan,review:'none'},label=>label==='size-receipt'?size:undefined);
 expect(run.outcome.state,String(run.outcome.error)).toBe('succeeded');expect(run.value.status).toBe('complete');expect(run.prompts['size-receipt']).toContain('git diff --numstat');
 expect(run.value.sizeReceipt).toEqual({baseSha:plan.baseSha,candidate:{head:plan.baseSha,diffHash:'b'.repeat(40)},
  added:{application:8,test:2,generated:3},estimate:plan.estimate,delta:{application:7,test:2,generated:3},
  binaryPaths:['fixture.png'],unclassifiedPaths:[],persistenceOrCoordination:'none'});
});
test('feature-factory keeps size path lists when rows reconcile even if additions do not',async()=>{
 const unclassified={...size,rawAdded:14,paths:[...size.paths.slice(0,-1),{path:'LICENSE',kind:'unclassified',added:1}]};
 for(const [receipt,unclassifiedPaths,binaryPaths] of [
  [unclassified,['LICENSE'],['fixture.png']], [{...size,rawPathCount:6},null,null], [{...size,rawAdded:12},[],['fixture.png']],
 ] as const){
  const run=await build({sizeReceipt:true,review:'none'},label=>label==='size-receipt'?receipt:undefined);
  expect(run.value).toMatchObject({status:'complete',sizeReceipt:{candidate:{head:size.head,diffHash:size.diffHash},added:null,delta:null,
   unclassifiedPaths,binaryPaths}});
 }
});
test('deep-code-review sends the contract to reviewers and the existing skeptic',async()=>{
 const file='app.ts',verdict={refuted:false,reasoning:'verified',inContract:false,recommend:'replan'};
 const run=await runCatalog('deep-code-review',{contract:requirement,dimensions:['correctness']},label=>{
  if(label==='scope')return {diffCommand:'git diff',files:[file],summary:'s'};
  if(label==='review:correctness')return {findings:[finding(file)]};
  if(label==='verify:app.ts')return verdict;
 });
 for(const label of ['review:correctness','verify:app.ts'])expect(run.prompts[label]).toContain(requirement);
 expect(run.value.confirmed).toMatchObject([{file,verdict}]);
});
for(const dimensions of ['correctness',null,['correctness',1]])test(`deep-code-review rejects malformed dimensions: ${JSON.stringify(dimensions)}`,async()=>{
 const run=await runCatalog('deep-code-review',{dimensions},label=>label==='scope'?{diffCommand:'git diff',files:['app.ts'],summary:'s'}:{findings:[]});
 expect(run.value).toEqual({error:expect.stringContaining('args.dimensions')});
 expect(run.labels.some(label=>label.startsWith('review:'))).toBe(false);
});

test('deep-code-review reports incomplete coverage when no dimensions are selected',async()=>{
 const run=await runCatalog('deep-code-review',{dimensions:[]},label=>label==='scope'?{diffCommand:'git diff',files:['app.ts'],summary:'s'}:undefined);
 expect(run.labels).toEqual(['scope']);
 expect(run.value).toMatchObject({reviewIncomplete:true,confirmed:[],report:'Review incomplete: no review dimensions selected.'});
});
for(const supported of [false,true])test(`deep-code-review names unsupported dimensions with${supported?'':'out'} a supported dimension`,async()=>{
 const dimensions=['unknown','typo',...(supported?['correctness']:[])];
 const run=await runCatalog('deep-code-review',{dimensions},label=>label==='scope'?{diffCommand:'git diff',files:['app.ts'],summary:'s'}:{findings:[]});
 expect(run.labels).toEqual(supported?['scope','review:correctness']:['scope']);
 expect(run.value).toMatchObject({reviewIncomplete:true,confirmed:[],report:expect.stringContaining('Unsupported review dimensions: unknown, typo.')});
});
test('deep-code-review keeps findings when synthesis returns null or cannot start',async()=>{
 const file='app.ts';
 const outputs=(label:string)=>label==='scope'?{diffCommand:'git diff',files:[file],summary:'s'}
  :label==='review:correctness'?{findings:[finding(file)]}:label==='verify:app.ts'?{refuted:false,reasoning:'verified'}:null;
 for(const exhausted of [false,true]){
  const run=await runCatalog('deep-code-review',{dimensions:['correctness']},outputs,exhausted?1000:undefined,
   {spendAt:exhausted?'verify:app.ts':undefined});
  expect(run.labels.includes('report')).toBe(!exhausted);
  expect(run.value).toMatchObject({confirmed:[{file}],report:'Report synthesis unavailable. 1 confirmed finding(s); 0 refuted.'});
 }
});
const repairable={...finding('src/app/a.ts'),verdict:{refuted:false,reasoning:'verified',inContract:true,recommend:'fix',requirement,fixPaths:['src/app/a.ts']}};
for(const [name,result,reason] of [
 ['text','review skipped','Review result is not an object.'],
 ['error',{error:'Review failed',confirmed:[repairable]},'Review failed'],
 ['missing confirmed',{},'Review result has no confirmed findings array.'],
 ['invalid confirmed',{confirmed:{}},'Review result has no confirmed findings array.'],
 ['invalid unresolved',{confirmed:[repairable],unresolved:null},'unresolved'],
] as const)test(`feature-factory treats a review result with ${name} as incomplete`,async()=>{
 for(const review of ['per-module','final']){
  const run=await runCatalog('feature-factory',{stage:'build',approvedPlan:plan,sizeReceipt:false,review},undefined,undefined,
   {children:{'deep-code-review':`return ${JSON.stringify(result)}`}});
  expect(run.outcome.state,String(run.outcome.error)).toBe('succeeded');
  expect(run.value).toMatchObject({status:'partial',reviewIncomplete:true,reviewIncompleteReason:expect.stringContaining(reason)});
  expect(run.labels).toEqual(['build:app','verify']);
 }
});

test('feature-factory processes confirmed findings even when review coverage is incomplete',async()=>{
 const outside={...finding('src/app/unrelated.ts'),verdict:{refuted:false,reasoning:'verified',inContract:false,recommend:'decline'}};
 const unverified=finding('src/app/unverified.ts');
 const result={confirmed:[repairable,outside,unverified],reviewIncomplete:true,report:'Reviewer unavailable.'};
 const run=await runCatalog('feature-factory',{stage:'build',approvedPlan:plan,sizeReceipt:false},
  label=>label==='repair:app'?{status:'done',summary:'Fixed',decisionsNeeded:[]}:undefined,undefined,
  {children:{'deep-code-review':`return ${JSON.stringify(result)}`}});
 expect(run.labels).toEqual(['build:app','repair:app','verify']);
 expect(run.prompts['repair:app']).toContain(repairable.file);
 expect(run.prompts['repair:app']).not.toContain(outside.file);
 expect(run.prompts['repair:app']).not.toContain(unverified.file);
 expect(run.value).toMatchObject({status:'partial',reviewIncomplete:true,reviewIncompleteReason:result.report,unresolvedFindings:[unverified],
  decisionsNeeded:[{summary:outside.title,recommend:'decline',blocks:false}]});
});

test('feature-factory reports confirmed rows with missing or malformed verdicts as unresolved',async()=>{
 const valid={refuted:false,reasoning:'verified',inContract:true,recommend:'fix',requirement,fixPaths:['src/app/c.ts']};
 const malformed=[null,finding('src/app/a.ts'),{...finding('src/app/b.ts'),verdict:null},
  {...finding('src/app/c.ts'),verdict:{...valid,refuted:true}},
  {...finding('src/app/d.ts'),verdict:{...valid,fixPaths:'src/app/d.ts'}},
  {...finding('src/app/e.ts'),verdict:{...valid,receipt:4}},
  {...finding('src/app/f.ts'),verdict:{...valid,recommend:'skip'}}];
 const run=await runCatalog('feature-factory',{stage:'build',approvedPlan:plan,sizeReceipt:false},undefined,undefined,
  {children:{'deep-code-review':`return ${JSON.stringify({confirmed:malformed})}`}});
 expect(run.labels).toEqual(['build:app','verify']);
 expect(run.value).toMatchObject({status:'partial',reviewIncomplete:true,unresolvedFindings:malformed,decisionsNeeded:[]});
});
test('feature-factory reports the findings from each unavailable or incomplete repair, not completed repairs',async()=>{
 const modules=[row('app','src/app'),row('lib','lib'),row('web','web')];
 const confirmed=modules.flatMap(m=>(m.name==='app'?['a.ts','b.ts']:['a.ts']).map(name=>{
  const file=m.fileAreas[0]+'/'+name;
  return {...finding(file),verdict:{refuted:false,reasoning:'verified',inContract:true,recommend:'fix',requirement,fixPaths:[file]}};
 }));
 const run=await runCatalog('feature-factory',{stage:'build',approvedPlan:{...plan,modules},review:'final',sizeReceipt:false},
  label=>label==='repair:app'?null:label==='repair:lib'?{status:'partial',summary:'Could not validate lib',decisionsNeeded:[]}
   :label==='repair:web'?{status:'done',summary:'Fixed',decisionsNeeded:[]}:undefined,undefined,
  {children:{'deep-code-review':`return ${JSON.stringify({confirmed})}`}});
 expect(run.labels.filter(l=>l.startsWith('repair:')).sort()).toEqual(['repair:app','repair:lib','repair:web']);
 expect(run.value.status).toBe('partial');
 expect(run.value.decisionsNeeded).toEqual(confirmed.slice(0,3).map(f=>({summary:f.title,recommend:'fix',blocks:true,
  evidence:`${f.file}:10 — empty greeting; ${f.file.startsWith('lib')?'repair partial: Could not validate lib':'repair unavailable'}`})));
});
const sdlcState={goal:'Fixture',plan:['implement','qa'],cursor:0,artifacts:{},paths:{},log:[]};
test('SDLC records only a complete build and retains evidence for incomplete reports',async()=>{
 for(const implementation of [{status:'partial',verification:'Tests failed',decisionsNeeded:[request]},
  {status:'error',error:'No valid approval'},'complete',{path:'src/app'}]){
  const run=await runCatalog('sdlc-orchestrator',{state:sdlcState,completed:{implement:implementation}},undefined,1000);
  expect(run.value).toMatchObject({status:'checkpoint',reason:'handoff',stage:'implement',implementation,state:{cursor:0,artifacts:{},paths:{}}});
  expect(run.labels).toEqual([]);
 }
 const complete={status:'complete',verification:'Passed'};
 const run=await runCatalog('sdlc-orchestrator',{state:sdlcState,completed:{implement:complete}},undefined,undefined,
  {children:{'acceptance-qa-batch':'return {summary:"QA ran"}'}});
 expect(run.value).toMatchObject({status:'complete',stagesRun:['implement','qa'],artifacts:{implement:complete,qa:{summary:'QA ran'}}});
 expect(run.labels).toContain('gate:qa');
});
test('SDLC carries build arguments through a spec checkpoint and honors explicit resume overrides',async()=>{
 const first=await runCatalog('sdlc-orchestrator',{goal:'Fixture',stage:'build',approvedPlan:plan},
  label=>label==='intake'?{entryStage:'spec',plan:['spec','implement','qa'],flags:{}}:undefined);
 expect(first.value).toMatchObject({stage:'spec',state:{stage:'build',approvedPlan:plan}});
 const override={...plan,smallestPath:'A shorter path'};
 for(const overrides of [{},{stage:'plan',approvedPlan:override}]){
  const run=await runCatalog('sdlc-orchestrator',{state:first.value.state,completed:{spec:{path:'docs/spec.md'}},...overrides});
  const expected={stage:'build',approvedPlan:plan,...overrides};
  expect(run.value).toMatchObject({stage:'implement',runThisNext:{workflow:'feature-factory',args:{prd:'docs/spec.md',...expected}},state:expected});
 }
});
test('SDLC returns implementation planning to the lead without advancing to QA',async()=>{
 const state={goal:'Fixture',plan:['implement','qa'],cursor:0,artifacts:{},paths:{},log:[]};
 const proposal={status:'needs_plan_decision',proposedPlan:plan,decisionsNeeded:[request]};
 const run=await runCatalog('sdlc-orchestrator',{state,completed:{implement:proposal},stage:'build',approvedPlan:plan},undefined,1000);
 expect(run.labels).toEqual([]);
 expect(run.value).toMatchObject({status:'checkpoint',reason:'handoff',stage:'implement',proposedPlan:plan,decisionsNeeded:[request],
  runThisNext:{workflow:'feature-factory',args:{stage:'build',approvedPlan:plan}},state:{cursor:0,artifacts:{}}});
});
