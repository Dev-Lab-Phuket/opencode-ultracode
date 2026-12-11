import {openSync,closeSync,fstatSync,lstatSync,readFileSync,constants} from 'node:fs';
import {join,dirname,basename} from 'node:path';
import {createHash} from 'node:crypto';
import type {Store} from './store';
import {unlinkAt} from './publication';
/** Only generated UUID scripts immediately inside this store's runs directory. */
export function collectArchiveScripts(store:Store,limit:number){
 let scanned=0,filesDeleted=0,bytesDeleted=0;const skipped:Record<string,number>={};
 const skip=(reason:string)=>{skipped[reason]=(skipped[reason]??0)+1;};
 // Bounded keyset scan; no archive row or audit is rewritten after deletion.
 const prior=cursors.get(store)??0;if(prior===-1)return {scanned,filesDeleted,bytesDeleted,continuation:false,skippedReasons:[]};const rows=store.db.query('SELECT rowid,run_id,payload FROM run_archives WHERE rowid>? ORDER BY rowid LIMIT ?').all(prior,limit+1) as {rowid:number;run_id:string;payload:string}[],batch=rows.slice(0,limit);
 for(const row of batch){scanned++;const archive=JSON.parse(row.payload),path=archive.scriptPath;
  if(!path){skip('NO_SCRIPT');continue;}
  const root=join(store.root,'runs'),name=basename(path);
  if(dirname(path)!==root||!name.startsWith(row.run_id+'-')||!/^[a-f0-9-]{36}-[a-z0-9-]{1,64}\.js$/.test(name)){skip('SCRIPT_OUTSIDE_STORE_OR_UNKNOWN');continue;}
  let dir:number|undefined,file:number|undefined;
  try{
   dir=openSync(root,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);const identity=fstatSync(dir),current=lstatSync(root);
   if(current.isSymbolicLink()||identity.dev!==current.dev||identity.ino!==current.ino||(identity.mode&0o077))throw Error('SCRIPT_DIRECTORY_CHANGED');
   file=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);const info=fstatSync(file);
   if(!info.isFile()||info.size>2*1024*1024){skip('SCRIPT_UNKNOWN_OR_LARGE');continue;}
   const digest=createHash('sha256').update(readFileSync(file)).digest('hex');
   if(digest!==archive.sourceHash){skip('SCRIPT_EDITED');continue;}
   store.assertOwner();const final=lstatSync(root),leaf=lstatSync(path);if(final.dev!==identity.dev||final.ino!==identity.ino||leaf.dev!==info.dev||leaf.ino!==info.ino||leaf.isSymbolicLink())throw Error('SCRIPT_DIRECTORY_CHANGED');
   if(unlinkAt(dir,name,true)){filesDeleted++;bytesDeleted+=info.size;}
   const after=lstatSync(root);if(after.dev!==identity.dev||after.ino!==identity.ino)throw Error('SCRIPT_DIRECTORY_CHANGED');
  }catch(error){skip((error as NodeJS.ErrnoException).code==='ENOENT'?'SCRIPT_ALREADY_MISSING':'SCRIPT_UNSAFE_OR_DELETE_FAILED');}
  finally{if(file!==undefined)closeSync(file);if(dir!==undefined)closeSync(dir);}
 }
 const end=batch.at(-1)?.rowid??prior,continuation=rows.some(r=>r.rowid>end);cursors.set(store,continuation?end:-1);
 return {scanned,filesDeleted,bytesDeleted,continuation,skippedReasons:Object.entries(skipped).map(([reason,count])=>({reason,count}))};
}
const cursors=new WeakMap<Store,number>();
export function closeScriptScan(store:Store){cursors.delete(store);}
