import {availableParallelism} from 'node:os';
import {resolve} from 'node:path';
import {buildNative} from '../src/runtime/build-native';
import {hostTemplate} from './test-host-template';
export function workers(value=process.env.ULTRACODE_TEST_WORKERS){
 const count=value===undefined?Math.min(4,Math.max(1,Math.floor(availableParallelism()/2))):Number(value);
 if(!Number.isInteger(count)||count<1||count>64)throw Error('ULTRACODE_TEST_WORKERS must be an integer from 1 to 64');
 return count;
}
// Artifact replacement and legacy resource-sensitive probes never overlap readers.
export const exclusive=new Set(['test/integration/supervisor-oracle.test.ts','test/integration/native-artifacts.test.ts','test/host/recovery.test.ts','test/host/execution.test.ts']);
const parallelSupported=Bun.spawnSync(['bun','test','--help'],{stdout:'pipe',stderr:'pipe'}).stdout.toString().includes('--parallel=');
export async function execute(args:string[],env:Record<string,string|undefined>=process.env){
 const start=performance.now();const child=Bun.spawn(['bun',...args],{env,stdout:'inherit',stderr:'inherit'});
 const code=await child.exited;const label=args[0]==='test'?`test (${args.filter(arg=>arg.endsWith('.test.ts')).length} files${args.find(arg=>arg.startsWith('--parallel='))?', '+args.find(arg=>arg.startsWith('--parallel=')):''})`:args.join(' ');console.log(`[timing] ${label}: ${((performance.now()-start)/1000).toFixed(2)}s (exit ${code})`);return code;
}
export async function suite(name:string,selected?:string[]){
 if(!['unit','security','integration','host'].includes(name))throw Error('Unknown test suite: '+name);
 if(process.env.ULTRACODE_TEST_NATIVE_READY!=='1'){await buildNative();await (await import('./build-tui')).buildTui();await (await import('./build-server')).buildServer();}
 const files=selected??Array.from(new Bun.Glob(name==='integration'?'test/{integration,reference}/**/*.test.ts':'test/'+name+'/**/*.test.ts').scanSync('.')).sort();
 const normal=files.filter(file=>!exclusive.has(file));const isolated=files.filter(file=>exclusive.has(file));
 const env={...process.env,ULTRACODE_TEST_NATIVE_READY:'1'};
 const template=name==='host'?await hostTemplate():undefined;
 if(template)Object.assign(env,{ULTRACODE_TEST_HOST_TEMPLATE:template.root});
 try{
 const timing=process.env.ULTRACODE_TEST_TIMING_DIR;
 const timingArgs=timing?['--timings='+resolve(timing,'test-'+name+'.json'),'--update-timings']:[];
 // Explicit paths prevent accidental discovery of fixture/helper tests.
 if(normal.length){
  const parallel=name==='integration'||name==='host';
  const code=parallel&&!parallelSupported?await (await import('./test-shard')).shards(normal.map(file=>resolve(file)),env):await execute(['test',...normal.map(file=>resolve(file)),...timingArgs,...(parallel?['--parallel='+workers()]:[])],env);
  if(code)return code;
 }
 for(const file of isolated){const code=await execute(['test',resolve(file),...timingArgs],env);if(code)return code;}
 return 0;
 }finally{await template?.close();}
}
if(import.meta.main)process.exit(await suite(process.argv[2]??''));
