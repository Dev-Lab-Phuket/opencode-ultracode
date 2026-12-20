import {execFileSync} from 'node:child_process';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {ROOT,ENGINE_COMMIT,ARCHIVE_SHA,nativeIdentity} from '../src/runtime/build-native';
import {verifyPublication} from '../src/storage/build-publication';
if(process.platform!=='darwin'||process.arch!=='arm64')throw Error('RELEASE_PLATFORM_UNPROVEN');
await nativeIdentity();verifyPublication();
for(const file of ['dist/native-worker','dist/publication.dylib']){
 if((await readFile(ROOT+file)).includes(ROOT))throw Error('BUILD_PATH_IN_RELEASE: '+file);
}
let archive:Uint8Array;try{archive=execFileSync('git',['-C',ROOT+'dist/native-tracker-source','archive',ENGINE_COMMIT],{maxBuffer:32*1024*1024,stdio:['ignore','pipe','ignore']});}catch{archive=await readFile(ROOT+'vendor/quickjs-ng.tar');}
if(createHash('sha256').update(archive).digest('hex')!==ARCHIVE_SHA)throw Error('ENGINE_ARCHIVE_MISMATCH');
await mkdir(ROOT+'vendor',{recursive:true});await writeFile(ROOT+'vendor/quickjs-ng.tar',archive);
// Bun pack omits bun.lock even when listed: ship an explicit preserved copy.
await writeFile(ROOT+'vendor/dependencies.lock',await readFile(ROOT+'bun.lock'));
console.info('Verified native worker, publication shim and pinned source archive; pack includes explicit dist files only.');
