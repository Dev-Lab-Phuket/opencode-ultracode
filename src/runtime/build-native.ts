import {execFileSync,spawnSync} from 'node:child_process';
import {relative} from 'node:path';
import {createHash} from 'node:crypto';
import {GUEST_V1} from './guest-v1';
import {buildPublication} from '../storage/build-publication';
import {appleClang} from './compiler';
export const ENGINE_COMMIT='6a9fe9af5ca0bf7c49ae697edef44864272317d1';
export const ARCHIVE_SHA='3071bf6c3c0382dcffc4ce1a8e72601d7fef3d5a551ba36d8188413c2c0d8b2e';
export const ROOT=new URL('../../',import.meta.url).pathname;
export const BINARY=ROOT+'dist/native-worker';
const directory=ROOT+'dist/native-tracker-source';
// Keep the builder's checkout path out of debug information and sanitizer diagnostics.
export const workerFlags=['-O1','-g','-fdebug-compilation-dir=.','-fsanitize=address,undefined','-fno-sanitize-recover=all','-fno-omit-frame-pointer','-D_GNU_SOURCE'];
export function workerArgs(directory:string,target:string){
 const sourceDir=relative(ROOT,directory);
 return [...workerFlags,'-I',sourceDir,'src/runtime/native-worker.c',...['quickjs.c','cutils.c','dtoa.c','libregexp.c','libunicode.c'].map(p=>sourceDir+'/'+p),'-o',target,'-lm','-lpthread'];
}
const sha=(bytes:Uint8Array|string)=>createHash('sha256').update(bytes).digest('hex');
const command=(cmd:string,args:string[])=>execFileSync(cmd,args,{cwd:ROOT,encoding:'utf8',timeout:60000,maxBuffer:1024*1024});
export async function buildNative():Promise<void>{
 buildPublication();
 if(process.platform!=='darwin')throw Error('NATIVE_PLATFORM_UNPROVEN');
 if(!await Bun.file(directory+'/.git/HEAD').exists())command('git',['clone','--depth','1','--branch','v0.11.0','https://github.com/quickjs-ng/quickjs.git',directory]);
 if(command('git',['-C',directory,'rev-parse','HEAD']).trim()!==ENGINE_COMMIT)throw Error('ENGINE_COMMIT_MISMATCH');
 if(command('git',['-C',directory,'status','--porcelain','--untracked-files=all','--ignored']).trim())throw Error('ENGINE_DIRTY');
 const archive=execFileSync('git',['-C',directory,'archive','HEAD'],{maxBuffer:32*1024*1024});
 if(sha(archive)!==ARCHIVE_SHA)throw Error('ENGINE_ARCHIVE_MISMATCH');
 const tree=command('git',['-C',directory,'ls-tree','-r','--full-tree',ENGINE_COMMIT]);
 for(const row of tree.trim().split('\n')){if(row==='160000 commit a5e69a1534de88d1eb29b76657d84c8541b72df7\ttest262')continue;const match=/^(100644|100755) blob ([0-9a-f]{40})\t(.+)$/.exec(row);if(!match)throw Error('SOURCE_MANIFEST_TYPE');const bytes=await Bun.file(directory+'/'+match[3]).bytes();const digest=createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');if(digest!==match[2])throw Error('SOURCE_MANIFEST_MISMATCH:'+match[3]);}
 const compiler=appleClang();
 const flags=workerFlags;
 const built=spawnSync('/usr/bin/clang',workerArgs(directory,BINARY),{cwd:ROOT,encoding:'utf8',timeout:60000});
 if(built.status!==0)throw Error('NATIVE_BUILD:'+built.stderr);
 const identity={engine:ENGINE_COMMIT,archive:ARCHIVE_SHA,compiler,flags,platform:process.platform,arch:process.arch,source:sha(await Bun.file(ROOT+'src/runtime/native-worker.c').bytes()),bootstrap:sha(GUEST_V1),binary:sha(await Bun.file(BINARY).bytes())};
 // Generated build output, not a hand-authored source artifact.
 await Bun.write(BINARY+'.json',JSON.stringify(identity));
}
export async function nativeIdentity():Promise<Record<string,unknown>>{
 const identity=await Bun.file(BINARY+'.json').json();
 const expected={engine:ENGINE_COMMIT,archive:ARCHIVE_SHA,source:sha(await Bun.file(ROOT+'src/runtime/native-worker.c').bytes()),bootstrap:sha(GUEST_V1),binary:sha(await Bun.file(BINARY).bytes()),platform:process.platform,arch:process.arch};
 const mismatches=Object.entries(expected).filter(([field,value])=>identity[field]!==value).map(([field,value])=>`${field}: expected=${JSON.stringify(value)} observed=${JSON.stringify(identity[field])}`);
 if(mismatches.length)throw Error('BINARY_PROVENANCE: '+mismatches.join('; ')+'. Refusing stale or modified native artifacts. From a trusted source tree run bun run rebuild:native (verified bundled archive) or bun run build (verified pinned checkout), then retry. Do not edit the manifest to match.');
 return identity;
}
if(import.meta.main)await buildNative();
