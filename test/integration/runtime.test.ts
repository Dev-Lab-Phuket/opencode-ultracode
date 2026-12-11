import {expect,test} from 'bun:test';
import {run} from '../../src/runtime/runner';
import {FakeAdapter} from '../../src/runtime/fake-adapter';
test('primary agent returns output and terminal errors return null',async()=>{
 const ok=await run('return await agent("hello");',new FakeAdapter(),{runId:'primary'});expect(ok.value).toBe('hello');
 const adapter=new FakeAdapter(async()=>({ok:false,error:{code:'DENIED',message:'no',retryable:false,outcomeCertainty:'known_terminal'},usage:null}));
 expect((await run('return await agent("hello");',adapter,{runId:'failed-agent'})).value).toBeNull();
});
test('parallel barrier absorbs throws; pipeline skips remaining stages of failed items',async()=>{
 const r=await run('const p=await parallel([()=>1,()=>{throw Error("no")},async()=>3]);const q=await pipeline([1,2],(v,o,i)=>{if(i)throw Error("drop");return v+o},(v,o,i)=>({v,o,i}));return {p,q};',new FakeAdapter(),{runId:'helpers'});
 expect(r.value).toEqual({p:[1,null,3],q:[{v:2,o:1,i:0},null]});
});
test('budget equality blocks subsequent calls, not the completed result',async()=>{
 const adapter=new FakeAdapter(async()=>({ok:true,output:'done',usage:{inputTokens:2}}));
 const r=await run('const first=await agent("x");let blocked=false;try{await agent("y")}catch(e){blocked=true}return {first,blocked,spent:budget.spent(),remaining:budget.remaining()};',adapter,{runId:'budget',budget:2});
 expect(r.value).toEqual({first:'done',blocked:true,spent:2,remaining:0});expect(adapter.events.filter(e=>e.type==='creating')).toHaveLength(1);
});
test('concurrent sibling children work but grandchildren are refused',async()=>{
 const workflows=[{name:'leaf',source:'return await agent(args);'},{name:'branch',source:'return await workflow("leaf","no");'}];
 const r=await run('return await parallel([()=>workflow("leaf","a"),()=>workflow("leaf","b"),()=>workflow("branch")]);',new FakeAdapter(),{runId:'children',workflows});
 expect(r.value).toEqual(['a','b',null]);
});
test('a saved-workflow catalog larger than the 1 MiB frame still starts; children load by name when called',async()=>{
 // Each source is near the 256 KiB per-workflow limit; together they are far beyond the start frame.
 const filler='// '+'x'.repeat(250000)+'\n';
 const workflows=[...Array.from({length:6},(_,n)=>({name:'big-'+n,source:filler+'return "unused '+n+'";'})),{name:'leaf',source:filler+'return await agent(args);'}];
 expect(workflows.reduce((n,w)=>n+w.source.length,0)).toBeGreaterThan(1048576);
 const adapter=new FakeAdapter();
 const r=await run('const a=await agent("first");const b=await parallel([()=>workflow("leaf","x"),()=>workflow("leaf","y")]);let missing=false;try{await workflow("absent")}catch(e){missing=String(e).includes("WORKFLOW_NOT_FOUND: absent")}return {a,b,missing,after:await agent("last")};',adapter,{runId:'big-catalog',workflows});
 expect(r.state,r.error).toBe('succeeded');expect(r.value).toEqual({a:'first',b:['x','y'],missing:true,after:'last'});
 // Catalog pages do not consume agent call ids: ordinals stay dense for replay.
 expect(r.trace.filter(e=>e.type==='call').map(e=>e.id)).toEqual([1,2,3,4]);
 // One escape-heavy file that cannot fit a frame fails only the script that calls it, never every run.
 const heavy={name:'heavy',source:'return "'+'\\\\'.repeat(130000)+'";'};
 const ok=await run('return await workflow("leaf","z");',new FakeAdapter(),{runId:'heavy-unused',workflows:[heavy,...workflows]});expect(ok.state,ok.error).toBe('succeeded');expect(ok.value).toBe('z');
 const called=await run('return await workflow("heavy");',new FakeAdapter(),{runId:'heavy-called',workflows:[heavy]});expect(called.state).toBe('failed');expect(called.error).toContain('WORKFLOW_FRAME_SIZE');
 // Control characters escape to six bytes each, past the default 1 MiB canonical bound: still only a call-time failure.
 const control={name:'control',source:'return "'+'\u0001'.repeat(260000)+'";'};
 const spared=await run('return 1;',new FakeAdapter(),{runId:'control-unused',workflows:[control]});expect(spared.state,spared.error).toBe('succeeded');
 const hit=await run('return await workflow("control");',new FakeAdapter(),{runId:'control-called',workflows:[control]});expect(hit.error).toContain('WORKFLOW_FRAME_SIZE');
});
test('leading comments preserve pure meta and exact phase titles',async()=>{
 const r=await run('/* header */\nexport const meta={name:"meta",description:"test",phases:[{title:"Scan"}]};phase("Scan");return await agent("x");',new FakeAdapter(),{runId:'meta'});
 expect(r.state).toBe('succeeded');expect(r.phases).toEqual([{id:'phase-1',name:'Scan'}]);
});
test('legacy workflow object surface is absent',async()=>{
 const r=await run('return ["agent","parallel","pipeline","phase","log","runInfo"].map(k=>typeof workflow[k]);',new FakeAdapter(),{runId:'no-legacy'});expect(r.value).toEqual(Array(6).fill('undefined'));
});
test('generated child script uses authorized directories and refuses symlinks',async()=>{
 const {mkdtemp,writeFile,symlink,rm,realpath}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');const root=await realpath(await mkdtemp(join(tmpdir(),'child-script-')));
 try{const path=join(root,'leaf.js');await writeFile(path,'return await agent(args.text);');const source='return await workflow({scriptPath:args.path,args:{text:"child"}});';const result=await run(source,new FakeAdapter(),{runId:'script-child',args:{path},scriptDirectories:[root]});expect(result.state,result.error).toBe('succeeded');expect(result.value).toBe('child');await symlink(path,join(root,'link.js'));const denied=await run(source,new FakeAdapter(),{runId:'symlink-child',args:{path:join(root,'link.js')},scriptDirectories:[root]});expect(denied.state).toBe('failed');expect(denied.error).toContain('SYMLINK');}finally{await rm(root,{recursive:true,force:true});}
});
