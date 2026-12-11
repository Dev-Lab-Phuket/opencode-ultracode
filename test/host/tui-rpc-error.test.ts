import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { PrivateHost } from '../../src/host/private-host';
import { rpcErrorMessage } from '../../src/tui/errors';
import { OpenCode } from '@opencode/client';
import { actionErrors } from '../../src/control/action-rpc';

test('TUI action RPC preserves safe missing-run and authorization rejections without mutation', async () => {
 const host = await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts')});
 try {
  const session = async () => { const raw = await host.request('POST','/api/session',{agent:'build',location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}) as {data?:{id:string};id?:string}; return raw.data?.id ?? raw.id!; };
  const origin = await session(), other = await session();
  const client = OpenCode.make({baseUrl:host.url,fetch:Object.assign(async (...[input,init]:Parameters<typeof fetch>) => {const request=new Request(input,init);return host.response(request.method,new URL(request.url).pathname,await request.json());},{preconnect:fetch.preconnect})});
  const rpc = client.rpc({id:'ultracode.actions.v1',methods:{request:{input:{type:'object'},output:{type:'object'},errors:actionErrors}},events:{}} as const);
  const action = async (sessionID:string,id:string) => {try {await rpc.request({sessionID,action:'stop',id},{location:{directory:host.directory}});throw Error('expected rejection');}catch(error){return error as {type:string;message:string;data:{code:string}};}};
  const missing = await action(origin,'missing');
  expect(missing.type).toBe('action.rejected');
  expect(missing.data).toEqual({code:'RUN_NOT_FOUND'});
  expect(rpcErrorMessage(missing)).toContain('RUN_NOT_FOUND: Not in this project');
  expect(missing.message).not.toContain('RPC call failed');
  await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin,tool:'ultracode_run',request:{source:'return "private prompt";'}}});
  const initial:any=await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin}});const id=initial.output.runs[0].id;
  const snapshot = () => host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{scope:'all'}});
  // Compare against a settled run so concurrent progress cannot masquerade as mutation.
  for (let i = 0; i < 200; i++) { const view:any = await snapshot(); if (view.output.runs.find((r:any)=>r.id===id)?.state==='succeeded') break; await Bun.sleep(50); }
  // The view settles once completion delivery finishes and the task records its final update time.
  let before:any = await snapshot(); for (let i = 0; i < 100; i++) { await Bun.sleep(100); const next = await snapshot(); if (JSON.stringify(next) === JSON.stringify(before)) break; before = next; }
  const denied = await action(other,id);
  expect(denied.data).toEqual({code:'ACTION_SESSION_FAMILY_DENIED'});
  expect(denied.type).toBe('action.rejected');
  expect(denied.message).not.toContain('private prompt');
  expect(await snapshot()).toEqual(before);
 } finally { await host.close(); }
},40000);
