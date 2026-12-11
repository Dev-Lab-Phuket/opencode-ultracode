import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {resolve,relative,isAbsolute,join,dirname,parse,sep} from 'node:path';
import {privatePath,pinnedDirectory} from '../storage/paths';
export function runScriptsOption(value:unknown):'data'|'project'{if(value===undefined)return 'data';if(value!=='data'&&value!=='project')throw Error('RUN_SCRIPTS_DIRECTORY: expected data or project');return value;}
export function runScriptsDirectory(data:string,project:string,option:unknown){return runScriptsOption(option)==='project'?join(project,'.opencode','ultracode','runs'):join(data,'runs');}
const inside=(root:string,path:string)=>{const rel=relative(root,path);return !!rel&&!rel.startsWith('..'+sep)&&rel!=='..'&&!isAbsolute(rel);};
export async function readRunScript(path:string,allowed:string[]){
 const requested=resolve(path),root=allowed.map(p=>resolve(p)).find(p=>inside(p,requested));if(!root||!requested.endsWith('.js'))throw Error('SCRIPT_PATH_DENIED');
 // Reject symlinks in every directory component, including allowed roots.
 let cursor=parse(requested).root;for(const part of requested.slice(cursor.length).split('/').filter(Boolean)){cursor=join(cursor,part);if((await lstat(cursor)).isSymbolicLink())throw Error('SCRIPT_SYMLINK');}
 const actual=await realpath(requested);if(!inside(await realpath(root),actual))throw Error('SCRIPT_PATH_DENIED');
 const parent=await pinnedDirectory(dirname(requested));try{const file=await open(requested,constants.O_RDONLY|constants.O_NOFOLLOW);try{const stat=await file.stat();if(!stat.isFile()||stat.size>2*1024*1024)throw Error('SCRIPT_FILE_LIMIT');const source=await file.readFile('utf8');await parent.verify();return source;}finally{await file.close();}}finally{await parent.handle.close();}
}
export async function persistRunScript(directory:string,id:string,title:string,source:string){
 const root=await privatePath(directory),slug=title.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,64)||'workflow';
 const path=join(root,id+'-'+slug+'.js'),parent=await pinnedDirectory(root);try{const file=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{await file.writeFile(source);await file.sync();await parent.verify();}finally{await file.close();}}finally{await parent.handle.close();}return path;
}
