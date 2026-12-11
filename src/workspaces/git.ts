import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const exec=promisify(execFile);
export const git=async(cwd:string,...args:string[])=>{const {stdout}=await exec('git',['-c','core.hooksPath=/dev/null',...args],{cwd,encoding:'utf8',timeout:30000,maxBuffer:256*1024*1024,env:{...process.env,GIT_TERMINAL_PROMPT:'0'}});return args.includes('-z')?stdout:stdout.trim();};
export async function cleanupWorktree(repo:string,record:{workspace:string},_root:string){
 if(await git(record.workspace,'status','--porcelain'))throw Error('WORKTREE_DIRTY: retained uncommitted changes');
 await git(repo,'worktree','remove',record.workspace);
}
export function isolationPushDenied(tool:string,input:unknown){if(!/(?:^|[_ .:/-])(?:shell|bash)$/.test(tool))return false;const value=input as {command?:unknown;cmd?:unknown};const command=value?.command??value?.cmd;return typeof command==='string'&&new RegExp('(?:^|[;&|()\\s])(?:\\S*/)?git\\s+(?:(?:-C|-c|--git-dir|--work-tree)\\s+\\S+\\s+)*push(?:\\s|$)','i').test(command);}
