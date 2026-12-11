import {dlopen,FFIType,ptr} from 'bun:ffi';
import {shimBinary,verifyPublication} from './build-publication';
verifyPublication();
const native=dlopen(shimBinary,{uc_publish:{args:[FFIType.i32,FFIType.ptr,FFIType.ptr,FFIType.ptr,FFIType.u64],returns:FFIType.i32},uc_unlink:{args:[FFIType.i32,FFIType.ptr],returns:FFIType.i32}});
export function unlinkAt(directoryFd:number,name:string,script=false):boolean{
 if(!(script?/^[a-f0-9-]{36}-[a-z0-9-]{1,64}\.js$/:/^[a-f0-9]{64}$/).test(name))throw Error('ARTIFACT_NAME');
 const result=native.symbols.uc_unlink(directoryFd,ptr(Buffer.from(name+'\0')));
 if(result===10)return false;if(result!==0)throw Error('ARTIFACT_UNLINK:'+result);return true;
}
export function publishAt(directoryFd:number,hash:string,tempName:string,text:string|Uint8Array):void{
 if(!/^[a-zA-Z0-9.-]+$/.test(hash)||!/^[a-zA-Z0-9.-]+$/.test(tempName))throw Error('ARTIFACT_NAME');
 const temp=Buffer.from(tempName+'\0'),target=Buffer.from(hash+'\0'),bytes=Buffer.from(text);
 const result=native.symbols.uc_publish(directoryFd,ptr(temp),ptr(target),ptr(bytes),bytes.length);
 if(result===10)throw Error('ARTIFACT_EXISTS');if(result!==0)throw Error('ARTIFACT_PUBLICATION:'+result);
}
