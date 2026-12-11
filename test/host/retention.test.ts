import {expect,test} from 'bun:test';
import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
interface ToolOutput {text?:string;error?:string}
const unwrap=<T>(value:unknown):T=>(value as {data?:T}).data??value as T;
test('installed retention tool inventories without mutation and enforces native maintenance denial',async()=>{
 const provider=mockProvider();let host:PrivateHost|undefined;
 try{
  host=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
  const origin=unwrap<{id:string}>(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'},{action:'ultracode.maintenance',resource:'*',effect:'deny'}]}));
  const invoke=async(input:unknown)=>(await host!.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool:'ultracode_control',request:{action:'retention',input}}}) as {output:ToolOutput}).output;
  const first=await invoke({});expect(first.error).toBeUndefined();const report=JSON.parse(first.text!);expect(report.dryRun).toBe(true);expect(report.implementation).toBe('artifact-reclamation');expect(report.actual.filesDeleted).toBe(0);expect(report.policy.familyMembers).toBe(1000);expect(report.policy.familyRows).toBe(100000);expect(report.policy.familyBytes).toBe(67108864);expect(report.policy.familyArtifactBytes).toBe(67108864);expect(report.archive.coverage).toMatchObject({examined:0,total:0,limit:100,complete:true,continuation:false});expect(report.inspection.coverage.complete).toBe(true);expect(report.estimate.complete).toBe(true);
  expect((await invoke({operation:'apply'})).error).toContain('RETENTION_CONFIRMATION_REQUIRED');
  const denied=await invoke({operation:'apply',confirm:true});expect(denied.error).toBeDefined();expect(denied.error).not.toContain('RETENTION_UNAVAILABLE');expect(denied.text).toBeUndefined();expect((await invoke({operation:'compact',confirm:true})).error).toBeDefined();
  const after=await invoke({operation:'report'});expect(after.error).toBeUndefined();expect(JSON.parse(after.text!).categories).toEqual(report.categories);
  expect(unwrap<unknown[]>(await host.request('GET','/api/session/'+origin.id+'/permission'))).toEqual([]);
  const allowed=unwrap<{id:string}>(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  const seeded=await host.request('POST','/api/rpc/ultracode.retention.fixture/seed',{input:{}}) as {output:{scheduled:boolean}};expect(seeded.output.scheduled).toBe(true);
  const apply=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:allowed.id,tool:'ultracode_control',request:{action:'retention',input:{operation:'apply',confirm:true}}}}) as {output:ToolOutput};expect(apply.output.error).toBeUndefined();const actual=JSON.parse(apply.output.text!);expect(actual.detailsExpired).toBe(1);expect(actual.logicalBytesFreed).toBeGreaterThan(1000);expect(provider.requests).toBe(0);
 }finally{try{await host?.close();}finally{provider.close();}}
},60000);
