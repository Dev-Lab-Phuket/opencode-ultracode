import {realpath,stat} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {relative,isAbsolute,resolve} from 'node:path';
const exec=promisify(execFile);
/** Placement only: safe during owned native work; never samples changing content. */
export async function validateWorkspacePlacement(requested:string,invoking:string){
 const origin=await realpath(invoking),directory=await realpath(resolve(origin,requested));
 if(!(await stat(directory)).isDirectory())throw Error('Workspace must be a directory.');
 const inside=relative(origin,directory);if(directory!==origin&&(inside.startsWith('..')||isAbsolute(inside))){
  try{const common=async(cwd:string)=>realpath(resolve(cwd,(await exec('git',['rev-parse','--git-common-dir'],{cwd,encoding:'utf8',timeout:30000})).stdout.trim()));if(await common(origin)!==await common(directory)||await realpath((await exec('git',['rev-parse','--show-toplevel'],{cwd:directory,encoding:'utf8',timeout:30000})).stdout.trim())!==directory)throw Error('different repository');}
  catch{throw Error('Workspace must be inside the session directory or another linked worktree of the same repository.');}
 }
 return {directory,kind:'directory' as const};
}
export async function invokingWorkspace(requested:string,invoking:string,_limits?:unknown){
 const {directory}=await validateWorkspacePlacement(requested,invoking);
 return {directory,baseline:null,writeScope:directory};
}
