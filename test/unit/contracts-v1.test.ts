import { expect, test } from 'bun:test';
import { getQuickJS } from 'quickjs-emscripten';
import { canonical, parseJSON } from '../../src/contracts/json';
import { assertSchema, validateSchema } from '../../src/contracts/schema';
import { Decoder, encode, message, outcome, spec } from '../../src/contracts/v1';

test('strict JSON canonical ordering, no behavior or exotic values',()=>{
 expect(canonical({z:1,a:[null,true]})).toBe('{"a":[null,true],"z":1}');
 let executed=false;
 for(const value of [undefined,NaN,1n,()=>1,new Date(),new Map(),{get x(){executed=true;return 1;}},{toJSON(){executed=true;return 1;}},new Array(2),Object.assign([1],{extra:1})]) expect(()=>canonical(value)).toThrow();
 const cyclic:Record<string,unknown>={}; cyclic.self=cyclic; expect(()=>canonical(cyclic)).toThrow();
 expect(executed).toBe(false);
 expect(()=>parseJSON('1e999')).toThrow();
 expect(()=>parseJSON('['.repeat(66)+'0'+']'.repeat(66))).toThrow();
 expect(()=>canonical('é'.repeat(1024*1024))).toThrow();
});
test('strict version/run ownership, frame fragmentation and declarations',()=>{
 const decoder=new Decoder(); const frame=encode('run-1','call',{id:1,spec:{label:'a',role:'reader',prompt:'read'}});
 const messages:unknown[]=[]; for(const b of frame) messages.push(...decoder.push(Uint8Array.of(b))); decoder.end();
 expect(message(messages[0],'run-1').type).toBe('call');
 expect(()=>message(messages[0],'another')).toThrow();
 expect(()=>message({v:1,runId:'r',type:'idle',payload:{extra:1}},'r')).toThrow();
 expect(()=>message({v:0,runId:'r',type:'idle',payload:{}},'r')).toThrow();
 const huge=Buffer.alloc(4);huge.writeUInt32BE(2*1024*1024);expect(()=>new Decoder().push(huge)).toThrow();
 const partial=new Decoder();partial.push(Uint8Array.of(0));expect(()=>partial.end()).toThrow();
});
test('bounded Draft2020-12 supported local schema validation',()=>{
 const schema={$schema:'https://json-schema.org/draft/2020-12/schema',$defs:{n:{type:'integer',minimum:0}},type:'object',properties:{n:{$ref:'#/$defs/n'}},required:['n'],additionalProperties:false};
 expect(()=>assertSchema(schema,{n:2})).not.toThrow();
 for(const v of [{n:-1},{n:1.5},{n:1,x:2},{}]) expect(()=>assertSchema(schema,v)).toThrow();
 for(const s of [{$ref:'https://example.com/schema'},{pattern:'a+'},{type:'potato'},{description:'x'.repeat(65537)},{required:['x','x']},{items:[]},{allOf:[]}]) expect(()=>validateSchema(s)).toThrow();
 const loop={$defs:{loop:{$ref:'#/$defs/loop'}},$ref:'#/$defs/loop'};
 expect(()=>assertSchema(loop,1)).toThrow('SCHEMA_VALIDATION_LIMIT');
 expect(()=>validateSchema({$defs:Object.fromEntries(Array.from({length:1025},(_,i)=>['s'+i,true]))})).toThrow();
 expect(()=>assertSchema({prefixItems:[{type:'string'}],items:false},['ok',1])).toThrow();
 expect(()=>assertSchema({oneOf:[{type:'number'},{type:'integer'}]},1)).toThrow();
});
test('strict agent and operational envelopes preserve unknown usage',()=>{
 expect(spec({label:'a',role:'reader',prompt:'read'}).role).toBe('reader');
 expect(()=>spec({label:'a',role:'reader',prompt:'read',sessionID:'native'})).toThrow();
 expect(outcome({ok:true,output:1,usage:null}).usage).toBeNull();
 expect(()=>outcome({ok:true,output:1,usage:{cost:-1}})).toThrow();
 expect(()=>outcome({ok:false,error:{code:'DENIED',message:'no',retryable:false,outcomeCertainty:'unknown'},usage:null})).not.toThrow();
});
test('pinned interpreter silently ignores unsupported rejection tracker option',async()=>{
 const qjs=await getQuickJS(); let observed=0;
 const rt=qjs.newRuntime({promiseRejectionHandler:(()=>{observed++;}) as never});
 const ctx=rt.newContext();
 try {
  const result=ctx.evalCode('Promise.reject(new Error("unhandled"));');
  if(result.error) result.error.dispose(); else result.value.dispose();
  while(rt.hasPendingJob()){const job=rt.executePendingJobs(1);if(job.error)job.error.dispose();}
  expect(observed).toBe(0);
 }finally{ctx.dispose();rt.dispose();}
});
