import {constants} from 'node:fs';
import {copyFile,lstat,mkdir,readFile,realpath,chmod} from 'node:fs/promises';
import {join,relative,isAbsolute} from 'node:path';
import {git} from './git';
const paths=(text:string)=>text.split('\0').filter(Boolean);
const within=(root:string,path:string)=>{const rel=relative(root,path);return rel!== '..'&&!rel.startsWith('../')&&!isAbsolute(rel);};
export async function copyWorktreeIncludes(repo:string,workspace:string):Promise<string[]>{
 const root=await realpath(await git(repo,'rev-parse','--show-toplevel'));
 const include=join(root,'.worktreeinclude');
 try{await lstat(include);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;}
 if(!within(root,await realpath(include)))throw Error('WORKTREE_INCLUDE_ESCAPE: .worktreeinclude');
 const patterns=(await readFile(include,'utf8')).split(/\r?\n/);
 const ignored=new Set(paths(await git(root,'ls-files','-z','--others','--ignored','--exclude-standard')));
 const selected=paths(await git(root,'ls-files','-z','--others','--ignored','--exclude-from='+include)).filter(path=>ignored.has(path));
 // Git's ignored-directory pruning is part of Claude's **/ contract. Explicit
 // directory prefixes can reach inside; a leading **/ must name that directory.
 const directories:string[]=[];const ancestors=new Set<string>();
 for(const path of ignored){const parts=path.split('/');for(let i=1;i<parts.length;i++)ancestors.add(parts.slice(0,i).join('/')+'/');}
 for(const dir of ancestors){try{await git(root,'check-ignore','-q','--',dir);directories.push(dir);}catch(error){if((error as {code?:unknown}).code!==1)throw error;}}
 const reachable=new Set<string>();
 for(const pattern of patterns){
  if(!pattern||pattern.startsWith('#')||pattern.startsWith('!'))continue;
  const matches=paths(await git(root,'ls-files','-z','--others','--ignored','--exclude='+pattern));
  const directoryPattern=pattern.replace(/\/$/,'').replace(/(?<!\\) +$/,'');
  const matchedDirs=pattern.startsWith('**/')?directories.filter(dir=>new Bun.Glob(directoryPattern).match(dir.slice(0,-1))):[];
  const first=pattern.slice(3).split('/')[0];
  for(const path of matches)if(!pattern.startsWith('**/')||directories.every(dir=>!path.startsWith(dir)||dir.split('/').includes(first!)||matchedDirs.some(match=>dir.startsWith(match))))reachable.add(path);
 }
 const target=await realpath(workspace),copied:string[]=[];
 for(const path of selected){
  if(!reachable.has(path))continue;
  const source=join(root,path),destination=join(target,path);
  if(!within(root,await realpath(source)))throw Error('WORKTREE_INCLUDE_ESCAPE: '+path);
  // Check every destination ancestor before mkdir/copy: tracked directory links
  // must never redirect a local file outside the worktree.
  let current=target;
  for(const part of path.split('/').slice(0,-1)){
   current=join(current,part);
   try{const stat=await lstat(current);if(stat.isSymbolicLink()||!stat.isDirectory())throw Error('WORKTREE_INCLUDE_DESTINATION: '+path);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;await mkdir(current);}
  }
  const stat=await lstat(source);if(!stat.isFile()&&!stat.isSymbolicLink())continue;
  try{await copyFile(source,destination,constants.COPYFILE_EXCL);}catch(error){if((error as NodeJS.ErrnoException).code==='EEXIST')continue;throw error;}
  await chmod(destination,(await lstat(await realpath(source))).mode&0o777);copied.push(path);
 }
 return copied.sort();
}
