import {execFileSync} from 'node:child_process';import {readFileSync,writeFileSync,renameSync,mkdirSync,openSync,fsyncSync,closeSync} from 'node:fs';import {createHash,randomUUID} from 'node:crypto';import {appleClang,supportedCompiler} from '../runtime/compiler';
// Package-root relative so the path resolves the same from src/storage and from the dist/server bundle.
export const shimSource=new URL('../../src/storage/publication.c',import.meta.url).pathname;
export const shimBinary=new URL('../../dist/publication.dylib',import.meta.url).pathname;
const digest=(value:Uint8Array|string)=>createHash('sha256').update(value).digest('hex');
const shimFlags=['-dynamiclib','-install_name','@rpath/publication.dylib','-O2','-Wall','-Wextra','-Werror'];
export function buildPublication():void{
 if(process.platform!=='darwin')throw Error('STORAGE_PLATFORM_UNPROVEN');const compiler=appleClang('STORAGE_COMPILER_UNPROVEN');
 mkdirSync(new URL('../../dist/',import.meta.url),{recursive:true});const flags=shimFlags,temp=shimBinary+'.'+randomUUID();
 execFileSync('/usr/bin/clang',[...flags,shimSource,'-o',temp],{timeout:10000});const identity={source:digest(readFileSync(shimSource)),binary:digest(readFileSync(temp)),compiler,flags,platform:process.platform,arch:process.arch};const manifest=temp+'.json';writeFileSync(manifest,JSON.stringify(identity),{mode:0o600});for(const file of [temp,manifest]){const fd=openSync(file,'r');try{fsyncSync(fd);}finally{closeSync(fd);}}renameSync(temp,shimBinary);renameSync(manifest,shimBinary+'.json');const dir=openSync(new URL('../../dist/',import.meta.url),'r');try{fsyncSync(dir);}finally{closeSync(dir);}
}
export function verifyPublication(binary=shimBinary):void{
 const identity=JSON.parse(readFileSync(binary+'.json','utf8'));if(identity.source!==digest(readFileSync(shimSource))||identity.binary!==digest(readFileSync(binary))||identity.platform!==process.platform||identity.arch!==process.arch||!supportedCompiler(String(identity.compiler))||JSON.stringify(identity.flags)!==JSON.stringify(shimFlags))throw Error('SHIM_PROVENANCE');
}
if(import.meta.main)buildPublication();
