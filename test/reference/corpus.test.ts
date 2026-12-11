import { expect, test } from 'bun:test';
import { readdir, readFile, mkdtemp, rm } from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {Store} from '../../src/storage/store';
import {Controller} from '../../src/supervisor/controller';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { FakeAdapter } from '../../src/runtime/fake-adapter';
import { assertSchema } from '../../src/contracts/schema';
import type { JSONValue } from '../../src/contracts/json';
import {phaseTree} from '../../src/control/phase-tree';

const directory = fileURLToPath(new URL('../fixtures/reference-workflows/', import.meta.url));

// Header ARGS contracts, not guessed command-line strings. No agent performs I/O.
const argsByName: Record<string, JSONValue> = {
  'acceptance-qa-batch': { tickets: 'docs/backlog.md', scope: 'src/' },
  'acceptance-qa-deep': { criteria: 'A user can create a task.\nInvalid tasks are rejected.', target: 'src/' },
  'api-migration': { from: 'oldClient.get(path)', to: 'newClient.fetch(path)', paths: 'src/' },
  'bug-hunt': { scope: 'src/' },
  'codebase-atlas': { out: 'docs/atlas.md' },
  'dead-code-sweep': { scope: 'src/', apply: false },
  'deep-code-review': { target: 'HEAD~1..HEAD' },
  'dependency-upgrade': { package: 'typescript', toVersion: '5.9' },
  'design-tournament': { brief: 'Design a task API with validation and persistence.', context: 'src/' },
  'docs-drift-audit': { paths: 'docs/', fix: false },
  'feature-factory': { prd: 'docs/prd.md', codebase: 'src/' },
  'feedback-synthesis': { source: 'data/feedback.csv' },
  'flaky-test-hunt': { scope: 'test/', fix: false },
  'incident-investigation': { incident: 'Task creation returns HTTP 500 after the latest deploy.', artifacts: 'logs/' },
  'prd-decompose': { prd: 'docs/prd.md', codebase: 'src/' },
  'prd-to-spec': { prd: 'docs/prd.md', codebase: 'src/', decideArchitecture: true },
  'project-bootstrap': { spec: 'A task API', stack: 'TypeScript + Bun', apply: false },
  'refactor-campaign': { scope: 'src/', goal: 'Reduce duplication', apply: false },
  'release-gate': { range: 'HEAD~1..HEAD' },
  'release-notes': { since: 'HEAD~1', until: 'HEAD' },
  'requirements-to-prd': { input: 'Users need to create and list tasks.', product: 'Task API' },
  'research-synthesis': { question: 'Which embedded database fits a small Bun service?', depth: 'quick' },
  'roadmap-plan': { spec: 'docs/spec.md', horizon: 'MVP then GA' },
  'sdlc-orchestrator': { goal: 'Build a task API', autoApprove: true },
  'security-audit': { scope: 'src/' },
  'test-gap-filler': { scope: 'src/', framework: 'bun:test' },
};

// Deliberately only required properties: minimal schema validity, not invented
// domain coherence. One array element exercises fan-out instead of empty exits.
// Unsupported constructs fail loudly rather than fabricate a purportedly valid value.
export function minimalValue(schema: any): JSONValue {
  if (schema === true) return null;
  if (!schema || schema === false) throw Error('FIXTURE_UNSATISFIABLE_SCHEMA');
  if (Object.hasOwn(schema, 'const')) return schema.const;
  if (schema.enum) return schema.enum[0];
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (type) {
    case 'object': return Object.fromEntries((schema.required ?? []).map((key: string) => [key, minimalValue(schema.properties?.[key] ?? true)]));
    case 'array': {
      const count = Math.min(schema.maxItems ?? Infinity, Math.max(1, schema.minItems ?? 0));
      return Array.from({ length: count }, (_, i) => minimalValue(schema.prefixItems?.[i] ?? schema.items ?? true));
    }
    case 'string': return 'x'.repeat(Math.min(schema.maxLength ?? Infinity, Math.max(1, schema.minLength ?? 0)));
    case 'integer': return Math.ceil(schema.minimum ?? Math.min(0, schema.maximum ?? 0));
    case 'number': return schema.minimum ?? Math.min(0, schema.maximum ?? 0);
    case 'boolean': return true;
    case 'null': return null;
    default: throw Error('FIXTURE_SCHEMA_TYPE:' + JSON.stringify(schema));
  }
}

type Measurement = {
  workflow: string;
  result: 'completed' | 'failed' | 'rejected before running';
  agentCalls: number;
  peakConcurrentCalls: number;
  error: string | null;
  rejectedCalls: string[];
};

test('all 26 unmodified reference workflows complete on the real runtime', async () => {
  const files = (await readdir(directory)).filter(name => name.endsWith('.js')).sort();
  expect(files).toHaveLength(26);
  expect(files.map(file => file.slice(0, -3))).toEqual(Object.keys(argsByName).sort());
  // Same registry shape as saved workflows in the plugin: sibling name -> source.
  // Do not strip headers, rewrite exports, or inject helpers into the fixtures.
  const workflows = await Promise.all(files.map(async file => ({ name: file.slice(0, -3), source: await readFile(join(directory, file), 'utf8') })));
  const measurements: Measurement[] = [];
  const {lintWorkflow}=await import('../../src/library/lint');for(const entry of workflows)expect(lintWorkflow(entry.source,entry.name+'.js',workflows)).toMatchObject({ok:true});
  for (const { name, source } of workflows) {
    const rejectedCalls: string[] = [];
    const adapter = new FakeAdapter(async spec => {
      await Bun.sleep(5); // A real async interval makes overlapping calls observable.
      const output = spec.outputSchema === undefined ? 'fixture' : minimalValue(spec.outputSchema);
      if (spec.outputSchema !== undefined) assertSchema(spec.outputSchema, output);
      return { ok: true, output, usage: { inputTokens: 1, outputTokens: 1 } };
    });
    let result: Measurement['result'] = 'rejected before running';
    let error: string | null = null;
    try {
      const root=await mkdtemp(join(tmpdir(),'uc-corpus-')),store=await Store.open(root,join(root,'data'));store.acquire();
      let outcome:Awaited<ReturnType<Controller['execute']>>;try{const controller=new Controller(store,{create:(p,s)=>adapter.create(p.spec,p.attemptId,s),async reconcile(){return {status:'unknown'};}});const id=await controller.propose({source,args:argsByName[name],workspace:root,origin:'corpus',policy:{workflows},models:{},baseline:null});controller.approve(id,store.get(id).identity);outcome=await controller.execute(id,store.get(id).identity,null);
       if(name==='feature-factory'){const events=store.db.query('SELECT type,payload FROM run_events WHERE run_id=? ORDER BY seq').all(id) as {type:string;payload:string}[];const agents=store.calls(id).map(call=>({...JSON.parse(call.spec),state:call.state}));const phases=phaseTree(events,agents,store.get(id).state);expect(phases.map(p=>p.name)).toEqual(['Decompose','Plan modules','Implement','Review','Stabilize']);const decompose=phases[0]!.children![0]!;expect(decompose).toMatchObject({name:'prd-decompose',kind:'workflow',callIndex:1});expect(decompose.children!.map(p=>p.name)).toEqual(['Decompose','Merge','Verify coverage']);const review=phases[3]!.children![0]!;expect(review).toMatchObject({name:'deep-code-review',kind:'workflow',callIndex:2});expect(review.children!.length).toBeGreaterThan(0);expect(phases.every(p=>p.displayState==='done')).toBe(true);}
      }finally{store.close();await rm(root,{recursive:true,force:true});}
      result = outcome.state === 'succeeded' ? 'completed' : 'failed';
      error = outcome.error ?? null;
    } catch (cause) {
      error = String(cause);
    }
    const measurement = { workflow: name, result, agentCalls: adapter.events.filter(e => e.type === 'creating').length, peakConcurrentCalls: adapter.peak, error, rejectedCalls };
    measurements.push(measurement);
    console.log('REFERENCE_CORPUS ' + JSON.stringify(measurement));
  }
  console.log('REFERENCE_CORPUS_SUMMARY ' + JSON.stringify({ completed: measurements.filter(m => m.result === 'completed').length, total: measurements.length }));
  // Aggregate after measuring every script; never stop at the first incompatibility.
  expect(measurements.filter(m => m.result !== 'completed')).toEqual([]);
  for(const name of ['feature-factory','prd-decompose','deep-code-review'])expect(measurements.find(m=>m.workflow===name)!.peakConcurrentCalls,name).toBeGreaterThan(1);
}, 300000);
