import {constants} from 'node:fs';
import {open,lstat,mkdir} from 'node:fs/promises';
import {resolve,parse,join} from 'node:path';
// Inspect every component, not merely the final leaf. A plugin-owned parent must
// not be writable by other users; hostile same-UID code is outside this boundary.
export async function privatePath(path:string):Promise<string>{
 const requested=resolve(path);const absolute=process.platform==='darwin'&&requested.startsWith('/var/')?'/private'+requested:requested;const root=parse(absolute).root;let current=root;
 for(const part of absolute.slice(root.length).split('/').filter(Boolean)){
  current=join(current,part);await mkdir(current,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
  const info=await lstat(current);if(info.isSymbolicLink()||!info.isDirectory())throw Error('STORAGE_SYMLINK');
 }
 const info=await lstat(absolute);if(info.uid!==process.getuid?.()||(info.mode&0o022))throw Error('STORAGE_UNSAFE_PARENT');return absolute;
}
export async function pinnedDirectory(path:string){
 const handle=await open(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);const identity=await handle.stat();
 return {handle,identity,async verify(){const current=await lstat(path);if(current.isSymbolicLink()||current.dev!==identity.dev||current.ino!==identity.ino)throw Error('STORAGE_DIRECTORY_CHANGED');}};
}
