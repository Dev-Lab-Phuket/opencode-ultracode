import {mkdtemp,mkdir,cp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PrivateHost} from '../src/host/private-host';
/** Warm only an empty, stopped host. Never copy sessions, provider credentials, or plugin state. */
export async function hostTemplate(){
 const root=await mkdtemp(join(tmpdir(),'ultracode-template-'));
 let host:PrivateHost|undefined;
 try{
  host=await PrivateHost.start();await host.shutdown();
  // Retain only install/cache work, not the DB: host records embed absolute workspace paths.
  for(const name of ['cache']){await mkdir(join(root,name),{recursive:true});await cp(join(host.root,name),join(root,name),{recursive:true,force:true});}
  await host.close();return {root,close:()=>rm(root,{recursive:true,force:true})};
 }catch(error){try{await host?.close();}finally{await rm(root,{recursive:true,force:true});}throw error;}
}
