import type {Context} from '@opencode/plugin/promise/plugin';
import {Skill} from '@opencode/plugin';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
export async function installSkill(ctx:Context){
 const path=fileURLToPath(new URL('../../skills/ultracode/SKILL.md',import.meta.url));
 const source=await readFile(path,'utf8');
 const description=/^description: (.+)$/m.exec(source)![1];
 const content=source.split('---').slice(2).join('---').trim();
 return ctx.skill.transform(editor=>{if(!editor.list().some(skill=>String(skill.name)==='ultracode'))editor.add({id:Skill.ID.make('ultracode'),name:Skill.Name.make('ultracode'),description,path:path as Skill.Info['path'],content});});
}
