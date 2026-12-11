import {lstat,realpath,mkdir,open,rename,link,unlink,readdir} from 'node:fs/promises';
import {constants} from 'node:fs';import {join,dirname,relative,isAbsolute} from 'node:path';import {randomUUID,createHash} from 'node:crypto';
import {homedir} from 'node:os';import {execFile} from 'node:child_process';import {promisify} from 'node:util';
import {lintWorkflow} from './lint';
import type {Context} from '@opencode/plugin/promise/plugin';import {parseMeta,stripMeta,workflowName} from './meta';import {validateSource} from '../contracts/source';
export {workflowName} from './meta';
export const builtinDirectory=fileURLToPath(new URL('../../workflows/catalog/',import.meta.url));
import {fileURLToPath} from 'node:url';
import {originDirectory} from '../host/origin';
export const sourceHash=(source:string)=>createHash('sha256').update(source).digest('hex');
const exec=promisify(execFile),missing=(e:unknown)=>(e as NodeJS.ErrnoException).code==='ENOENT';
export function configDirectory(_ctx:Pick<Context,'options'>){return process.env.OPENCODE_CONFIG_DIR??join(process.env.XDG_CONFIG_HOME??join(homedir(),'.config'),'opencode');}
export async function workflowDirectories(workspace:string,repository:string,globalConfig:string){const current=await realpath(workspace),root=await realpath(repository),rel=relative(root,current);if(rel.startsWith('..')||isAbsolute(rel))throw Error('WORKFLOW_REPOSITORY_SCOPE');const dirs:string[]=[];let dir=current;while(true){dirs.push(join(dir,'.opencode','workflows'));if(dir===root)break;dir=dirname(dir);}return [...dirs,join(globalConfig,'workflows')];}
export async function sessionDirectories(ctx:Context,origin?:string){const workspace=origin?originDirectory(ctx,await ctx.session.get({sessionID:origin})):ctx.location.directory;let root=workspace;try{root=(await exec('git',['rev-parse','--show-toplevel'],{cwd:workspace,encoding:'utf8',timeout:5000})).stdout.trim();}catch{}return workflowDirectories(workspace,root,configDirectory(ctx));}
async function notSymlink(path:string){try{if((await lstat(path)).isSymbolicLink())throw Error('WORKFLOW_SYMLINK: '+path);}catch(e){if(!missing(e))throw e;}}
async function safeDirectory(directory:string,personal=false){if(!personal){await notSymlink(dirname(directory));await notSymlink(directory);}}
export async function loadWorkflow(directory:string,name:string,personal=false){workflowName(name);await safeDirectory(directory,personal);const path=join(directory,name+'.js');await notSymlink(path);const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{const s=await fd.stat();if(!s.isFile()||s.size>262144)throw Error('WORKFLOW_SIZE');const source=await fd.readFile('utf8');const {meta}=parseMeta(source,name);validateSource(source);const lint=lintWorkflow(source,path);if(!lint.ok)throw Error(JSON.stringify(lint.diagnostics));return {name,path,source,meta,sourceHash:sourceHash(source)};}finally{await fd.close();}}
export async function discoverWorkflows(directories:readonly string[]){const workflows:Awaited<ReturnType<typeof loadWorkflow>>[]=[],diagnostics:string[]=[],seen=new Set<string>();for(const [index,directory] of [...directories,builtinDirectory].entries()){try{await safeDirectory(directory,index===directories.length-1);for(const file of (await readdir(directory)).sort()){if(!file.endsWith('.js'))continue;const name=file.slice(0,-3);if(seen.has(name))continue;seen.add(name);try{workflows.push(await loadWorkflow(directory,name,index===directories.length-1));}catch(e){diagnostics.push(join(directory,file)+': '+String(e));}}}catch(e){if(!missing(e))diagnostics.push(directory+': '+String(e));}}return {workflows,diagnostics};}
/**
 * Cheap change signature for discoverWorkflows: directory and parent identities (symlink checks), the .js entries
 * and each file's identity, size and times. Equal signatures mean discovery would read the same files, so callers
 * that poll can skip reading and linting every workflow.
 */
export async function workflowSignature(directories:readonly string[]){
 const entry=async(path:string)=>{try{const s=await lstat(path);return [s.ino,s.size,s.mtimeMs,s.ctimeMs,s.isSymbolicLink(),s.isFile()];}catch(e){return [(e as NodeJS.ErrnoException).code??'error'];}};
 const parts:unknown[]=[];
 for(const directory of [...directories,builtinDirectory]){
  parts.push(directory,await entry(dirname(directory)),await entry(directory));
  let files:string[]=[];try{files=(await readdir(directory)).filter(file=>file.endsWith('.js')).sort();}catch(e){parts.push((e as NodeJS.ErrnoException).code??'error');continue;}
  for(const file of files)parts.push(file,await entry(join(directory,file)));
 }
 return JSON.stringify(parts);
}
export async function resolveWorkflow(directories:readonly string[],name:string){workflowName(name);const found=await discoverWorkflows(directories),saved=found.workflows.find(w=>w.name===name);if(!saved)throw Error('WORKFLOW_NOT_FOUND: '+name+' '+found.diagnostics.join('; '));return saved;}
export async function saveDirectory(directories:readonly string[],location:unknown){if(location==='personal')return directories.at(-1)!;if(location!=='project')throw Error('WORKFLOW_LOCATION');for(const dir of directories.slice(0,-1)){await safeDirectory(dir);try{if((await lstat(dir)).isDirectory())return dir;}catch(e){if(!missing(e))throw e;}}return directories.at(-2)!;}
export async function saveWorkflow(directory:string,name:string,source:string,description:string,overwrite=false,personal=false,preserveSource=false){workflowName(name);await safeDirectory(directory,personal);await mkdir(directory,{recursive:true,mode:0o700});await safeDirectory(directory,personal);const path=join(directory,name+'.js');await notSymlink(path);let exists=false;try{await lstat(path);exists=true;}catch(e){if(!missing(e))throw e;}if(exists&&!overwrite)throw Error('WORKFLOW_OVERWRITE_CONSENT');const text=preserveSource?source:'export const meta = '+JSON.stringify({...((stripMeta(source)!==source)?parseMeta(source).meta:{}),name,description})+';\n'+stripMeta(source).trimStart();validateSource(text);const lint=lintWorkflow(text,path);if(!lint.ok)throw Error(JSON.stringify(lint.diagnostics));const temp=path+'.'+randomUUID()+'.tmp';try{const fd=await open(temp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{await fd.writeFile(text);await fd.sync();}finally{await fd.close();}await safeDirectory(directory,personal);await notSymlink(path);if(overwrite)await rename(temp,path);else await link(temp,path);return {name,path};}finally{await unlink(temp).catch(e=>{if(!missing(e))throw e;});}}
export async function explainWorkflow(directories:readonly string[],name:string){const saved=await resolveWorkflow(directories,name);const end=saved.source.indexOf('*/');return {name:saved.name,path:saved.path,meta:saved.meta,phases:saved.meta.phases??[],header:saved.source.trimStart().startsWith('/*')&&end>=0?saved.source.slice(saved.source.indexOf('/*')+2,end).trim():'',builtin:saved.path.startsWith(builtinDirectory)};}
export async function exportWorkflow(directories:readonly string[],name:string,overwrite=false){
 // Export copies a built-in into the project; a project or personal workflow is already a file the caller can read.
 workflowName(name);try{await lstat(join(builtinDirectory,name+'.js'));}catch(e){if(!missing(e))throw e;const found=(await discoverWorkflows(directories)).workflows.find(w=>w.name===name);throw Error(found?'WORKFLOW_NOT_BUILTIN: '+name+' is a saved workflow at '+found.path+'; export only copies built-in workflows. Read or edit that file directly.':'WORKFLOW_NOT_FOUND: '+name);}
 const saved=await loadWorkflow(builtinDirectory,name);return saveWorkflow(directories[0]!,name,saved.source,saved.meta.description,overwrite,false,true);}
