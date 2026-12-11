import {Model, Plugin, Provider} from '@opencode/plugin';
import {open, writeFile} from 'node:fs/promises';
import {setupServer, PLUGIN_ID} from '../../../src/server';

// Real native execution only: no session projections, journal seeds, or tool-record edits.
export default Plugin.define({id: PLUGIN_ID, async setup(ctx) {
 const provider = Provider.ID.make('control-fixture');
 await ctx.provider.transform(editor => editor.add({
  info: {...Provider.Info.empty(provider), name: 'Orphan restart loopback fixture', activation: 'enabled',
   package: '@opencode/ai/providers/openai-compatible',
   settings: {baseURL: String(ctx.options.baseURL), apiKey: 'local-fixture-only'}},
  models: [{...Model.Info.default(provider, Model.ID.make('fixture')), name: 'fixture'}],
 }));
 await ctx.tool.transform(editor => editor.add({
  name: 'orphan_counter', description: 'Durably record an invocation, then block until interrupted.',
  input: {type: 'object', properties: {}}, options: {codemode: false},
  execute: async (_input, context) => {
   const file = await open(String(ctx.options.counterPath), 'a');
   try {
    await file.write(JSON.stringify({sessionID: context.sessionID}) + '\n');
    await file.sync();
   } finally { await file.close(); }
   await writeFile(String(ctx.options.counterPath) + '.ready', context.sessionID);
   await context.progress({title: 'Durable orphan counter recorded; native tool blocked', fixtureCounterDurable: true});
   await new Promise<void>(resolve => {
    if (context.signal.aborted) resolve();
    else context.signal.addEventListener('abort', () => resolve(), {once: true});
   });
   return {content: 'Tool interrupted after its durable effect; do not repeat it.'};
  },
 }));
 // Keep the deterministic child request narrow; origin completion delivery cannot execute the counter.
 await ctx.session.hook('context', async event => {
  for (const name of Object.keys(event.tools)) if (name !== 'orphan_counter') delete event.tools[name];
 });
 const cleanup = await setupServer(ctx);
 await ctx.rpc.register({id: 'ultracode.orphan.fixture', methods: {
  invoke: {input: {type: 'object'}, output: {type: 'object'}},
 }, events: {}}, {invoke: async input => {
  try {
   const args = input as {origin: string; request: any; tool?: string};
   const tool = (await ctx.tool.list()).find(t => t.id === (args.tool ?? 'ultracode_control'));
   if (!tool) throw Error('CONTROL_TOOL_MISSING');
   const result = await tool.execute(args.request as never, {
    sessionID: args.origin, agent: 'build', messageID: 'msg_orphan_fixture', id: 'call_orphan_fixture',
    signal: new AbortController().signal, progress: async () => {},
   } as never);
   return {text: result.content};
  } catch (error) { return {error: String(error)}; }
 }});
 return cleanup;
}});
