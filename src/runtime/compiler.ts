import {execFileSync} from 'node:child_process';
/** Oldest Apple Clang major the native sources are known to build with. Newer compilers are accepted:
 * provenance comes from the source and binary hashes recorded at build time, not from one exact toolchain. */
export const MIN_APPLE_CLANG_MAJOR=21;
export function appleClangMajor(version:string):number|undefined{const match=/^Apple clang version (\d+)\./.exec(version);return match?Number(match[1]):undefined;}
export function supportedCompiler(version:string):boolean{const major=appleClangMajor(version);return major!==undefined&&major>=MIN_APPLE_CLANG_MAJOR;}
/** Read /usr/bin/clang and fail unless it is Apple Clang MIN_APPLE_CLANG_MAJOR or newer. */
export function appleClang(code='COMPILER_UNPROVEN'):string{
 const version=execFileSync('/usr/bin/clang',['--version'],{encoding:'utf8',timeout:10000});
 if(!supportedCompiler(version))throw Error(code+': requires Apple clang '+MIN_APPLE_CLANG_MAJOR+' or newer; found '+(version.split('\n')[0]??'unknown'));
 return version;
}
