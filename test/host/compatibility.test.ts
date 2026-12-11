import {expect,test} from 'bun:test';
import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';

test('live host loads with capability detection and version-independent diagnostics',async()=>{
 const host=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts')});
 try{
  const info=await host.request('GET','/api/info') as {version:string};
  const {output}=await host.request('POST','/api/rpc/ultracode.compatibility.fixture/probe',{input:{}}) as {output:any};
  expect(output.actual.host).toBe(info.version);
  expect(Object.values(output.actual.required).every(Boolean)).toBe(true);
  expect(output.untested.host).toBe('3.0.0');
  expect(output.warnings.filter((message:string)=>message.includes('is untested'))).toHaveLength(1);
  expect(output.missing).toContain('HOST_CAPABILITY_MISSING: session.prompt (OpenCode '+info.version+')');
  expect(output.optional.optional['skill.transform']).toBe(false);
  expect(output.warnings.some((message:string)=>message.includes('missing optional capability skill.transform'))).toBe(true);
  const catalog=await host.request('POST','/api/rpc/ultracode.control.fixture/catalog',{input:{}}) as {output:{tools:string[]}};
  expect(catalog.output.tools).toContain('ultracode_run');
 }finally{await host.close();}
},20000);
