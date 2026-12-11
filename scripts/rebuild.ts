import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,writeFile,rename,rm,open} from 'node:fs/promises';
import {ROOT,ARCHIVE_SHA,ENGINE_COMMIT} from '../src/runtime/build-native';
import {GUEST_V1} from '../src/runtime/guest-v1';
import {appleClang} from '../src/runtime/compiler';
const sha=(v:string|Uint8Array)=>createHash('sha256').update(v).digest('hex');
const archive=await readFile(ROOT+'vendor/quickjs-ng.tar');if(sha(archive)!==ARCHIVE_SHA)throw Error('ENGINE_ARCHIVE_MISMATCH');
if(process.platform!=='darwin'||process.arch!=='arm64')throw Error('COMPILER_UNPROVEN: requires macOS on Apple Silicon');
const compiler=appleClang();
// Exclusive sibling staging directory: never overlay a persistent extraction.
const staging=await mkdtemp(ROOT+'dist/.verified-rebuild-');
const flags=['-O1','-g','-fsanitize=address,undefined','-fno-sanitize-recover=all','-fno-omit-frame-pointer','-D_GNU_SOURCE'];
try{
 const tar=staging+'/source.tar';await writeFile(tar,archive);execFileSync('tar',['-xf',tar,'-C',staging]);await rm(tar);
 const files=['quickjs.c','cutils.c','dtoa.c','libregexp.c','libunicode.c'];
 const worker=staging+'/native-worker';
 const compile=(source:string,target:string)=>execFileSync('/usr/bin/clang',[...flags,'-I',staging,source,...files.map(p=>staging+'/'+p),'-o',target,'-lm','-lpthread'],{timeout:60000});
 compile(ROOT+'src/runtime/native-worker.c',worker);
 const env={LANG:'C',TZ:'UTC',ASAN_OPTIONS:'abort_on_error=1:symbolize=0',UBSAN_OPTIONS:'halt_on_error=1'};
 const frame=Buffer.from(JSON.stringify({v:1,runId:'rebuild',type:'start',payload:{source:'return 17;',bootstrap:GUEST_V1,input:{args:null,info:{},limits:{heap:268435456,stack:524288,calls:4096,cpuMs:30000,sliceMs:250}},validateOnly:false,cpuGrant:30000}}));const header=Buffer.alloc(4);header.writeUInt32BE(frame.length);
 const smoke=Bun.spawnSync([worker],{env,stdin:Buffer.concat([header,frame]),timeout:3000});if(smoke.exitCode!==0||smoke.stderr.length||!smoke.stdout.toString().includes('"type":"result"'))throw Error('REBUILD_WORKER_SELFTEST');
 const identity={engine:ENGINE_COMMIT,archive:ARCHIVE_SHA,compiler,flags,platform:process.platform,arch:process.arch,source:sha(await readFile(ROOT+'src/runtime/native-worker.c')),bootstrap:sha(GUEST_V1),binary:sha(await readFile(worker)),verifiedExtraction:true};
 const manifest=worker+'.json';await writeFile(manifest,JSON.stringify(identity));
 if(JSON.parse(await readFile(manifest,'utf8')).binary!==sha(await readFile(worker)))throw Error('REBUILD_HASH');
 for(const path of [worker,manifest]){const fd=await open(path,'r');try{await fd.sync();}finally{await fd.close();}}
 if(process.env.ULTRACODE_REBUILD_FAULT==='before-publish')throw Error('REBUILD_FAULT_BEFORE_PUBLISH');
 // Each rename is atomic. A crash between them is refused by manifest hash checks.
 await rename(worker,ROOT+'dist/native-worker');await rename(manifest,ROOT+'dist/native-worker.json');
 const directory=await open(ROOT+'dist','r');try{await directory.sync();}finally{await directory.close();}
 const {buildPublication}=await import('../src/storage/build-publication');buildPublication();
 console.info('Rebuilt from exclusive verified archive extraction; worker selftest passed.');
}finally{await rm(staging,{recursive:true,force:true});}
