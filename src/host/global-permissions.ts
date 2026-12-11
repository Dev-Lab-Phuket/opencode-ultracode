import type {Context} from '@opencode/plugin/promise/plugin';
import type {Rule} from './policy';
import {readFile,realpath} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {homedir} from 'node:os';
export async function globalPermissionRules(ctx:Context):Promise<Rule[]>{
 const global=String(process.env.OPENCODE_CONFIG_DIR??join(process.env.XDG_CONFIG_HOME??join(homedir(),'.config'),'opencode'));
 const dirs:string[]=[];let dir:string=ctx.location.directory;
 while(true){dirs.unshift(dir);const parent=dirname(dir);if(parent===dir)break;dir=parent;}
 const names=['opencode.json','opencode.jsonc'];const system=process.platform==='darwin'?'/Library/Application Support/opencode':'/etc/opencode';const paths=[...new Set([...names.map(n=>join(system,n)),...names.map(n=>join(global,n)),...(process.env.OPENCODE_CONFIG?[process.env.OPENCODE_CONFIG]:[]),...dirs.flatMap(d=>names.map(n=>join(d,n))),...dirs.flatMap(d=>names.map(n=>join(d,'.opencode',n)))])];
 const rules:Rule[]=[];const seen=new Set<string>();
 for(const path of paths){try{const physical=await realpath(path);if(seen.has(physical))continue;seen.add(physical);const config=Bun.JSON5.parse(await readFile(path,'utf8')) as {permissions?:Rule[];permission?:string|Record<string,string|Record<string,string>>};if(Array.isArray(config.permissions))rules.push(...config.permissions);else if(config.permission){const legacy=typeof config.permission==='string'?{'*':config.permission}:config.permission;for(const [action,value] of Object.entries(legacy)){if(typeof value==='string')rules.push({action,resource:'*',effect:value as Rule['effect']});else for(const [resource,effect] of Object.entries(value))rules.push({action,resource,effect:effect as Rule['effect']});}}}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}}
 return rules.map(r=>{let resource=r.resource;if(['external_directory','read','edit'].includes(r.action)){for(const prefix of ['~','$HOME'])if(resource===prefix||resource.startsWith(prefix+'/')){resource=homedir()+resource.slice(prefix.length);break;}}return {...r,resource};});
}
