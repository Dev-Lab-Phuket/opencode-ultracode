import {expect, test} from 'bun:test';
import {readFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
import {isUnit} from './sessions';

const unwrap = (value: any) => value?.data ?? value;
const siblingPrompt = 'ORPHAN_RESTART_SUCCESSFUL_SIBLING';
const hangingPrompt = 'ORPHAN_RESTART_BLOCKED_WRITER';
const users = (messages: any[]) => messages.filter(message => message.type === 'user');
const tools = (messages: any[]) => messages.flatMap(message => message.type === 'assistant'
 ? message.content.filter((part: any) => part.type === 'tool') : []);
const hasPrompt = (body: any, text: string) => (body.messages ?? [])
 .some((message: any) => message.role === 'user' && JSON.stringify(message.content).includes(text));

async function until<T>(label: string, check: () => Promise<T | undefined>, timeout = 15_000): Promise<T> {
 const deadline = Date.now() + timeout;
 while (Date.now() < deadline) {
  const value = await check();
  if (value !== undefined) return value;
  await Bun.sleep(40);
 }
 throw Error('Orphan restart deadline: ' + label);
}

for (const crashContinuation of [false, true]) test('real running native tool survives workflow restart without replay'
 + (crashContinuation ? ' and a second crash during continuation' : ''), async () => {
 const provider = mockProvider();
 const plugin = resolve(import.meta.dir, 'orphan-restart-fixture/index.ts');
 const bodies: any[] = [];
 let holdContinuation = false,heldContinuation=false;
 provider.holdWhen(body => {
  bodies.push(structuredClone(body));
  const hold=holdContinuation && hasPrompt(body, hangingPrompt)
   && body.messages.some((message: any) => message.role === 'tool');
  if(hold)heldContinuation=true;return hold;
 });
 provider.setResponder(body => hasPrompt(body, hangingPrompt)
  ? {tool: {name: 'orphan_counter', input: {}}, text: 'writer reconciled interrupted effect'}
  : {text: 'successful sibling result'});
 let host = await PrivateHost.start({plugin, baseURL: provider.url});
 try {
  const origin = unwrap(await host.request('POST', '/api/session', {
   agent: 'build', model: {providerID: 'control-fixture', id: 'fixture'},
   location: {directory: host.directory}, permissions: [{action: '*', resource: '*', effect: 'allow'}],
  }));
  const invoke = async (request: any, tool = 'ultracode_control') => {
   const response: any = await host.request('POST', '/api/rpc/ultracode.orphan.fixture/invoke', {
    input: {origin: origin.id, request, tool},
   });
   expect(response.output.error, JSON.stringify(response)).toBeUndefined();
   return response.output;
  };
  const snapshot = async () => (await host.request('POST', '/api/rpc/ultracode.view.v1/snapshot', {
   input: {sessionID: origin.id},
  }) as any).output.runs[0];
  const history = async (id: string) => unwrap(await host.request('GET', '/api/session/' + id + '/context'));
  const counter = async () => {
   try { return (await readFile(join(host.root, 'orphan-counter.log'), 'utf8')).split('\n').slice(0, -1).map(line => JSON.parse(line)); }
   catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  };
  const started = await invoke({title: 'Real orphan tool restart', source:
   'const sibling=await agent(' + JSON.stringify(siblingPrompt) + ',{label:"successful sibling",agentType:"writer",stallMs:5000});'
   + 'const writer=await agent(' + JSON.stringify(hangingPrompt) + ',{label:"blocked writer",agentType:"writer",stallMs:5000});'
   + 'return {sibling,writer};'}, 'ultracode_run');
  expect(started.text).toContain('Started workflow');
  // Keep the project service loaded while waiting; the barrier is actual fsynced tool execution.
  const before = await until('durable tool effect and two original children', async () => {
   const run = await snapshot();
   return (await counter()).length === 1 && run?.agents.length === 2 ? run : undefined;
  });
  const sibling = before.agents.find((agent: any) => agent.label === 'successful sibling');
  const writer = before.agents.find((agent: any) => agent.label === 'blocked writer');
  expect(sibling.state).toBe('settled');
  expect(sibling.attempts).toHaveLength(1);
  expect(writer.attempts).toHaveLength(1);
  expect(await counter()).toEqual([{sessionID: writer.sessionID}]);
  const siblingUsers = users(await history(sibling.sessionID));
  const originalHistory = await until('persisted native running tool marker', async () => {
   const messages = await history(writer.sessionID);
   const ready = await Bun.file(join(host.root, 'orphan-counter.log.ready')).text().catch(() => '');
   return ready === writer.sessionID && tools(messages).some(tool => tool.name === 'orphan_counter' && tool.state.status === 'running')
    ? messages : undefined;
  });
  expect(users(originalHistory)).toHaveLength(1);
  const originalTool = tools(originalHistory).find(tool => tool.name === 'orphan_counter');
  const originalAttempt = writer.attempts[0].attemptId;
  const root = host.root;
  const requestsAtCrash = provider.requests;
  expect(bodies.filter(body => hasPrompt(body, siblingPrompt))).toHaveLength(1);
  // No graceful interrupt: leave the host's real running marker and side effect on disk.
  await host.crash();
  holdContinuation = crashContinuation;
  host = await PrivateHost.start({root, plugin, baseURL: provider.url});
  if (crashContinuation) {
   await until('provider is executing the same child restart continuation', async () => {
    const run = await snapshot();
    const messages = await history(writer.sessionID);
    // The provider latch proves the actual continuation request is held; streaming text
    // need not be projected into durable native history before process termination.
    return provider.requests > requestsAtCrash && users(messages).length === 2 && heldContinuation
     && bodies.some(body => hasPrompt(body, hangingPrompt)
      && body.messages.some((message: any) => message.role === 'tool')) ? run : undefined;
   });
   expect(await counter()).toEqual([{sessionID: writer.sessionID}]);
   const during = await history(writer.sessionID);
   expect(heldContinuation).toBe(true);
   expect(users(during)).toHaveLength(2);
   expect(tools(during).find(tool => tool.id === originalTool.id)?.state.status).toBe('error');
   await host.crash();
   holdContinuation = false;
   host = await PrivateHost.start({root, plugin, baseURL: provider.url});
  }
  const final = await until('original workflow succeeds automatically', async () => {
   const run = await snapshot();
   if (['failed', 'needs_attention', 'stopped'].includes(run?.state)) throw Error(JSON.stringify(run));
   return run?.state === 'succeeded' ? run : undefined;
  }, 20_000);
  expect(final.id).toBe(before.id);
  expect(final.restartCount).toBe(crashContinuation ? 2 : 1);
  expect(final.agents).toHaveLength(2);
  for (const original of [sibling, writer]) {
   const agent = final.agents.find((item: any) => item.agentId === original.agentId);
   expect(agent.sessionID).toBe(original.sessionID);
   expect(agent.attempts).toHaveLength(1);
   expect(agent.attempts[0].attemptId).toBe(original.attempts[0].attemptId);
   expect(agent.state).toBe('settled');
  }
  expect(await counter()).toEqual([{sessionID: writer.sessionID}]);
  expect(users(await history(sibling.sessionID))).toEqual(siblingUsers);
  const finalHistory = await history(writer.sessionID);
  const finalUsers = users(finalHistory);
  expect(finalUsers[0]).toEqual(users(originalHistory)[0]);
  expect(finalUsers.length).toBeGreaterThanOrEqual(2);
  expect(finalUsers.length).toBeLessThanOrEqual(crashContinuation ? 3 : 2);
  expect(new Set(finalUsers.map((message: any) => message.id)).size).toBe(finalUsers.length);
  const finalTools = tools(finalHistory).filter(tool => tool.name === 'orphan_counter');
  expect(finalTools).toHaveLength(1);
  expect(finalTools[0].id).toBe(originalTool.id);
  expect(finalTools[0].state.status).toBe('error');
  expect(JSON.stringify(finalTools[0])).toMatch(/abort|interrupt/i);
  const continuationBodies = bodies.filter(body => hasPrompt(body, hangingPrompt)
   && body.messages.some((message: any) => message.role === 'tool'));
  expect(continuationBodies).toHaveLength(crashContinuation ? 2 : 1);
  expect(JSON.stringify(continuationBodies[0].messages.filter((message: any) => message.role === 'tool')))
   .toMatch(/abort|interrupt/i);
  const children = unwrap(await host.request('GET', '/api/session')).filter(isUnit);
  expect(children.map((session: any) => session.id).sort()).toEqual([sibling.sessionID, writer.sessionID].sort());
  const inspected = JSON.parse((await invoke({action: 'inspect', id: final.id})).text);
  expect(inspected.events.filter((event: any) => ['AgentStalled', 'ReadOnlyRerun', 'OutputRepairRequested'].includes(event.type)))
   .toHaveLength(0);
  const continuations = inspected.events.filter((event: any) => event.type === 'RestartContinuation');
  expect(continuations.length).toBeGreaterThanOrEqual(1);
  expect(continuations.length).toBeLessThanOrEqual(crashContinuation ? 2 : 1);
  expect(continuations.every((event: any) => JSON.parse(event.payload).attemptId === originalAttempt)).toBe(true);
  expect(bodies.filter(body => hasPrompt(body, siblingPrompt))).toHaveLength(1);
  console.info('real orphan restart evidence', JSON.stringify({crashes: crashContinuation ? 2 : 1,
   run: final.id, child: writer.sessionID, attempt: originalAttempt, counter: (await counter()).length,
   siblingRequests: 1, continuationRequests: continuationBodies.length, users: finalUsers.length}));
 } catch (error) {
  try {
   const sessions = unwrap(await host.request('GET', '/api/session'));
   const histories = await Promise.all(sessions.map(async (session: any) => ({
    id: session.id, session: unwrap(await host.request('GET', '/api/session/' + session.id)),
    history: unwrap(await host.request('GET', '/api/session/' + session.id + '/context')),
   })));
   console.error('orphan restart failure evidence', JSON.stringify({providerRequests: provider.requests, histories}).slice(-24000));
  } catch { /* Preserve the original failure if the disposable host is no longer available. */ }
  throw error;
 } finally { await host.close(); provider.close(); }
}, 90_000);
