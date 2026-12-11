import {expect,test} from 'bun:test';
import {lintWorkflow} from '../../src/library/lint';
import {resolveEffort} from '../../src/host/effort';
import {validateSchema} from '../../src/contracts/schema';
const meta='/* header */ export const meta={name:"leaf",description:"test",phases:[{title:"Scan"}]};';
test('lint validates pure metadata, wrapped syntax, exact phases and determinism',()=>{
 expect(lintWorkflow(meta+'phase("Scan");return 1;','leaf.js').ok).toBe(true);
 expect(lintWorkflow(meta+'phase("scan");').diagnostics.some(d=>d.rule==='phase-contract')).toBe(true);
 for(const source of ['Date.now()','Math.random()','new Date()'])expect(lintWorkflow(meta+'return '+source).ok).toBe(false);
 expect(lintWorkflow('export const meta={name:"leaf",description:String("test")};').ok).toBe(false);
 expect(lintWorkflow(meta+'return (;').ok).toBe(false);
 expect(lintWorkflow(meta+'workflow("child");',undefined,[{name:'child',source:meta+'workflow("grandchild");'}]).ok).toBe(false);
});
// Regression: lead-written scripts awaited agent() per unit/milestone in a loop and averaged 1.13 concurrent agents.
test('sequential-agent advisory flags awaited agents in collection loops, not ordered or concurrent ones',async()=>{
 const {sequentialAgentLoops,sequentialWarning}=await import('../../src/library/lint');
 const head='export const meta={name:"leaf",description:"test"};\n';
 // Direct, through a local helper, and with an index loop over .length.
 expect(sequentialAgentLoops(head+'for (const u of args.units) {\n  await agent("build "+u);\n}')).toEqual([2]);
 expect(sequentialAgentLoops(head+'const build = u => agent("build "+u);\nfor (const u of args.units) await build(u);')).toEqual([3]);
 expect(sequentialAgentLoops(head+'async function unit(u){ const r = await agent(u); return r; }\nfor (let i = 0; i < units.length; i++) { await unit(units[i]); }')).toEqual([3]);
 expect(sequentialAgentLoops(head+'for (const m of milestones) { await workflow("feature-factory",{prd:m}); }')).toEqual([2]);
 // Ordered on purpose, concurrent lanes, retry/fix-until-green loops and loops that do not await agents are not flagged.
 expect(sequentialAgentLoops(head+'// sequential: each step edits the same migration\nfor (const u of units) await agent(u);')).toEqual([]);
 expect(sequentialAgentLoops(head+'for (const u of units) {\n  // sequential: consumes the previous result\n  await agent(u);\n}')).toEqual([]);
 expect(sequentialAgentLoops(head+'await parallel(groups.map(g => async () => { for (const u of g) await agent(u); }));')).toEqual([]);
 expect(sequentialAgentLoops(head+'let round = 0; while (!ok && round < 3) { ok = await agent("fix"); round++; }')).toEqual([]);
 expect(sequentialAgentLoops(head+'for (let r = 1; r <= 3; r++) { await agent("verify"); }')).toEqual([]);
 expect(sequentialAgentLoops(head+'const all = await parallel(units.map(u => () => agent(u)));\nfor (const r of all) log(String(r));')).toEqual([]);
 expect(sequentialAgentLoops('return (;')).toEqual([]);
 // Advisory text names the lines and the remedy; lint reports it as a warning that never fails the script.
 const text=sequentialWarning(head+'for (const u of units) await agent(u);\nfor (const m of ms) await agent(m);');
 expect(text).toContain('2 loops wait');expect(text).toContain('line 2, 3');expect(text).toContain('parallel() or pipeline()');expect(text).toContain('// sequential: <reason>');
 const lint=lintWorkflow(head+'for (const u of units) await agent(u);');expect(lint.ok).toBe(true);expect(lint.diagnostics.map(d=>d.rule)).toContain('sequential-agents');
 // None of the 26 shipped reference workflows trips it.
 const {readdir,readFile}=await import('node:fs/promises');const dir=new URL('../../workflows/catalog/',import.meta.url).pathname;
 for(const file of (await readdir(dir)).filter(f=>f.endsWith('.js')))expect(sequentialAgentLoops(await readFile(dir+file,'utf8')),file).toEqual([]);
});
test('high effort variants pass through or map to the highest available with a note',()=>{
 expect(resolveEffort('provider/model',{},'max',['low','high','max']).variant).toBe('max');
 expect(resolveEffort('provider/model',{},'xhigh',['low','high'])).toMatchObject({variant:'high',note:'effort xhigh mapped to high'});
 expect(resolveEffort('provider/model',{},'max',['xhigh'])).toMatchObject({variant:'xhigh',note:'effort max mapped to xhigh'});
});
test('schema annotations and unions are accepted without weakening assertion validation',()=>{
 expect(()=>validateSchema({type:['string','null'],description:'help',title:'Value',examples:['x'],customAnnotation:{value:1}})).not.toThrow();
 expect(()=>validateSchema({type:'potato',examples:[]})).toThrow();
});
test('role configuration accepts five effort levels and their mappings',async()=>{const {agentConfiguration}=await import('../../src/host/configuration');const result=await agentConfiguration({options:{roles:{writer:{defaultEffort:'max',maxEffort:'xhigh',effort:{xhigh:{variant:'xhigh'}}}}}} as any);expect(result.roles.writer.defaultEffort).toBe('max');expect(result.roles.writer.maxEffort).toBe('xhigh');});
