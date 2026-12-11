import {beforeAll,expect,test} from 'bun:test';
import {buildNative} from '../../scripts/test-native';
import {run} from '../../src/runtime/runner';
import {FakeAdapter} from '../../src/runtime/fake-adapter';
beforeAll(buildNative,60000);
const execute=(source:string,limits={})=>run(source,new FakeAdapter(),{runId:'security',limits,deadlineMs:3000});
test('native rejection matrix including unreachable promise GC and overflow',async()=>{
 for(const source of ['Promise.reject(1);return null;','(async()=>{throw 1})();return null;','Promise.resolve().then(()=>{throw 1});return null;','Promise.reject(1).catch(()=>{throw 2});return null;','Promise.all([Promise.reject(1)]);return null;','for(let i=0;i<5000;i++)Promise.reject(i);return null;']){
  const r=await execute(source);expect(r.state).toBe('failed');expect(r.error).toMatch(/UNHANDLED_REJECTION|REJECTION_REGISTRY_LIMIT/);expect(r.stderr).toBe('');
 }
 for(const source of ['try{await Promise.reject(1);}catch(e){}return true;','const p=Promise.reject(1);Promise.resolve().then(()=>p.catch(()=>{}));return true;','return await Promise.all([Promise.resolve(1),Promise.resolve(2)]);'])expect((await execute(source)).state).toBe('succeeded');
 const future=await execute('const p=Promise.reject(1);await agent("x",{label:"a",agentType:"reader"});p.catch(()=>{});return true;');expect(future.error).toBe('UNHANDLED_REJECTION');
},15000);
test('native no authority, clocks/random, constructors and prototype mutations',async()=>{
 const r=await execute('return [typeof Date,typeof Math.random,typeof performance,typeof process,typeof Bun,typeof fetch,typeof require,typeof std,typeof os,typeof Proxy,typeof SharedArrayBuffer,typeof Atomics,typeof setTimeout,({}).constructor.constructor("return typeof process")()];');
 expect(r.state).toBe('succeeded');expect(r.value).toEqual(['function','function',...Array(12).fill('undefined')]);for(const expression of ['Date.now()','Math.random()','new Date()'])expect((await execute('return '+expression+';')).error).toContain('DETERMINISM');
 for(const source of ['Object.prototype.escape=1;return 1;','JSON.stringify=()=>"null";return 1;'])expect((await execute(source)).state).toBe('failed');
 await expect(execute('import x from "fs";return x;')).rejects.toThrow();
 expect((await execute('try{await import("node:fs");return false;}catch(e){return true;}')).value).toBe(true);
},10000);
test('native hostile JSON, logs/phases/input/message/final bounds',async()=>{
 for(const source of ['return {get x(){throw Error("getter executed")}};','return {toJSON(){return 1}};','return new Map();','return 1n;','return NaN;','const x={};x.self=x;return x;','return "x".repeat(1048577);','return Array.from({length:65}).reduce(x=>[x],0);','log("é".repeat(3000));return null;','phase("a");phase("b");return null;','log("a");log("b");return null;','await parallel(Array.from({length:4097},()=>()=>1));return null;']){
  const r=await execute(source,{phases:1,logs:1});expect(r.state).toBe('failed');expect(r.stderr).toBe('');
 }
},15000);
test('resource failures identify the intended mechanism rather than arbitrary nonsuccess',async()=>{
 const loop=await execute('while(true){}',{sliceMs:20,watchdogMs:2000});expect(loop.error).toBe('SLICE_LIMIT');expect(loop.stderr).toBe('');
 const stack=await execute('function f(){return f()+1}return f();',{stack:65536,watchdogMs:2000});expect(stack.error).toContain('RangeError: Maximum call stack size exceeded');expect(stack.stderr).toBe('');
 const heap=await execute('return new ArrayBuffer(32000000);',{heap:4194304,watchdogMs:2000});expect(heap.error).toMatch(/out of memory|allocation/i);expect(heap.stderr).toBe('');
 const cpu=await execute('await new Promise(()=>{const f=()=>Promise.resolve().then(f);f()});return null;',{cpuMs:30,watchdogMs:2000});expect(cpu.error).toBe('CPU_LIMIT');expect(cpu.stderr).toBe('');
 const watchdog=await execute('while(true){}',{watchdogMs:100,sliceMs:250,cpuMs:30000});expect(watchdog.error).toBe('WATCHDOG');expect(watchdog.stderr).toBe('');
 const rss=await run('await agent("x",{label:"a",agentType:"reader"});return null;',new FakeAdapter(async()=>new Promise(()=>{})),{runId:'rss',limits:{rss:1},deadlineMs:3000});expect(rss.error).toBe('RSS_LIMIT');expect(rss.peakRss).toBeGreaterThan(1);expect(rss.stderr).toBe('');
},15000);
test('cumulative CPU spans external reply turns individually below slice',async()=>{
 // Do not calibrate guest work with iteration counts: ASan and machine load change
 // their elapsed cost. Reach real external checkpoints before consuming the rest
 // with short promise jobs (no individual job should exhaust the slice).
 // Alternate unchanged turn grants (native cumulative ceiling) and remaining
 // grants (durable journal accounting); neither may reset elapsed at replies.
 // Awaiting a scalar makes short jobs without retaining an endless promise chain.
 for(let sample=0;sample<6;sample++){
  const budget=200,charges:number[]=[],grants:{reply:number|null;remaining:number}[]=[];let spent=0;
  const r=await run('for(let i=0;i<3;i++)await agent("checkpoint",{label:"tick",agentType:"reader"});while(true)await 0;',new FakeAdapter(),{
   runId:'cumulative-'+sample,limits:{cpuMs:budget,sliceMs:250,watchdogMs:2000},deadlineMs:5000,
   journal:{cpuSettled(elapsed){charges.push(elapsed);spent+=elapsed;},cpuGrant(reply){const remaining=sample%2===0?budget:Math.max(1,Math.floor(budget-spent));grants.push({reply,remaining});return remaining;}}
  });
  expect(r.error).toBe('CPU_LIMIT');expect(r.stderr).toBe('');
  expect(r.trace.filter(e=>e.type==='release')).toHaveLength(3);
  expect(grants.map(g=>g.reply)).toEqual([null,1,2,3]);
  expect(charges).toHaveLength(3);expect(charges.every(elapsed=>elapsed>0&&elapsed<250)).toBe(true);
  expect(spent).toBeGreaterThan(0);expect(spent).toBeLessThan(budget);
  expect(grants[0].remaining).toBe(budget);
  for(let turn=1;turn<grants.length;turn++)expect(grants[turn].remaining).toBe(sample%2===0?budget:Math.max(1,Math.floor(budget-charges.slice(0,turn).reduce((sum,n)=>sum+n,0))));
  if(sample%2!==0)expect(grants[3].remaining).toBeLessThan(grants[0].remaining);
 }
},30000);

test("native sanitation reaches readiness within a guest watchdog under contention",async()=>{
 const results=await Promise.all(Array.from({length:16},(_,index)=>run("return 1;",new FakeAdapter(),{runId:"startup-"+index,limits:{watchdogMs:1000}})));
 for(const result of results){expect(result.error).toBeUndefined();expect(result.value).toBe(1);}
 for(const startupMs of [0,-1,Infinity,300001])await expect(run("return 1;",new FakeAdapter(),{runId:"invalid-startup",startupMs})).rejects.toThrow("STARTUP_TIMEOUT_RANGE");
},10000);
test('native descriptor inventory after sanitation and body-only validation',async()=>{
 const r=await run('return await agent("x",{label:"a",agentType:"reader"});',new FakeAdapter(async()=>{await Bun.sleep(150);return {ok:true,output:1,usage:null};}),{runId:'fds',inspectDescriptors:true});
 expect(r.state).toBe('succeeded');expect(r.descriptors).toBeDefined();
 const entries=r.descriptors as {fd:string;type:string;name:string}[];
 expect(entries.some(e=>e.type==='IPv4'||e.type==='IPv6')).toBe(false);
 expect(entries.filter(e=>/^\d+$/.test(e.fd)).map(e=>e.fd)).toEqual(['0','1','2']);
 const valid=await run('throw Error("do not execute");',new FakeAdapter(),{runId:'validate',validateOnly:true});expect(valid.state).toBe('succeeded');
 await expect(execute('});globalThis.escaped=1;(async function(){')).rejects.toThrow();
},10000);

test('native worker refuses malformed bridge headers, fields and depth',async()=>{
 const {execFile}=await import('node:child_process');const {BINARY}=await import('../../src/runtime/build-native');
 const framed=(text:string)=>{const b=Buffer.from(text),h=Buffer.alloc(4);h.writeUInt32BE(b.length);return Buffer.concat([h,b]);};
 const huge=Buffer.alloc(4);huge.writeUInt32BE(1048577);
 for(const bytes of [huge,framed('{'),framed(JSON.stringify({v:1,runId:'bad',type:'start',payload:{},extra:1})),framed('['.repeat(70)+'0'+']'.repeat(70))]){
  const status=await new Promise<{code:unknown;stderr:string}>(resolve=>{const child=execFile(BINARY,[],{env:{LANG:'C',TZ:'UTC',ASAN_OPTIONS:'abort_on_error=1:symbolize=0'},timeout:2000,killSignal:'SIGKILL',maxBuffer:4096},(error,_out,stderr)=>resolve({code:error?.code,stderr}));child.stdin?.end(bytes);});
  expect(status.code).toBe(1);expect(status.stderr).toBe('');
 }
},10000);

test('direct invalid native limits fail cleanly without indexing outside fixed call allocation',async()=>{
 const {execFile}=await import('node:child_process');const {BINARY}=await import('../../src/runtime/build-native');
 for(const limits of [{calls:4097},{calls:2147483647},{calls:1e100},{heap:1e100},{stack:2147483647},{cpuMs:2147483647},{sliceMs:2147483647}]){
  const text=JSON.stringify({v:1,runId:'limits',type:'start',payload:{source:'return null;',bootstrap:'(()=>{})',input:{args:null,info:{},limits:{heap:268435456,stack:524288,calls:4096,cpuMs:30000,sliceMs:250,...limits}},validateOnly:false,cpuGrant:1000}});const b=Buffer.from(text),h=Buffer.alloc(4);h.writeUInt32BE(b.length);
  const status=await new Promise<{code:unknown;stderr:string;stdout:string}>(resolve=>{const child=execFile(BINARY,[],{env:{LANG:'C',TZ:'UTC',ASAN_OPTIONS:'abort_on_error=1:symbolize=0',UBSAN_OPTIONS:'halt_on_error=1'},timeout:2000,killSignal:'SIGKILL',maxBuffer:4096},(error,stdout,stderr)=>resolve({code:error?.code,stderr,stdout}));child.stdin?.end(Buffer.concat([h,b]));});
  expect(status.code).toBe(1);expect(status.stderr).toBe('');expect(status.stdout).toContain('LIMIT_CONFIG');
 }
},15000);
