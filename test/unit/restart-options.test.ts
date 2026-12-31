import {expect,test} from 'bun:test';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {resolvePluginOptions} from '../../src/host/configuration';

test('startup validates resolved interrupted-tool option and preserves omitted/default semantics',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-restart-options-')),previous=process.env.OPENCODE_CONFIG_DIR;
 try{
  await mkdir(join(root,'.git'));process.env.OPENCODE_CONFIG_DIR=join(root,'global');
  const context=(options:Record<string,unknown>)=>({options,location:{directory:root}} as never);
  for(const value of [undefined,true,false]){const options=value===undefined?{}:{resumeInterruptedTools:value};expect((await resolvePluginOptions(context(options))).options.resumeInterruptedTools).toBe(value);}
  for(const value of ['true',0,1,null,{},[]])await expect(resolvePluginOptions(context({resumeInterruptedTools:value}))).rejects.toThrow('RESUME_INTERRUPTED_TOOLS_BOOLEAN');
  for(const value of [true,false])expect((await resolvePluginOptions(context({failOnRefusedTools:value}))).options.failOnRefusedTools).toBe(value);
  for(const value of ['false',0,null,{}])await expect(resolvePluginOptions(context({failOnRefusedTools:value}))).rejects.toThrow('FAIL_ON_REFUSED_TOOLS_BOOLEAN');
  for(const value of [undefined,true,false]){const options=value===undefined?{}:{stopLeftoverCommands:value};expect((await resolvePluginOptions(context(options))).options.stopLeftoverCommands).toBe(value);}
  for(const value of ['false',0,null,{}])await expect(resolvePluginOptions(context({stopLeftoverCommands:value}))).rejects.toThrow('STOP_LEFTOVER_COMMANDS_BOOLEAN');
  for(const value of [undefined,true,false]){const options=value===undefined?{}:{attachWorktreeAgents:value};expect((await resolvePluginOptions(context(options))).options.attachWorktreeAgents).toBe(value);}
  for(const value of ['false',0,null,{}])await expect(resolvePluginOptions(context({attachWorktreeAgents:value}))).rejects.toThrow('ATTACH_WORKTREE_AGENTS_BOOLEAN');
  // Project registration wins over selected host options, including invalid shadowed values.
  await writeFile(join(root,'opencode.json'),JSON.stringify({plugins:[{package:'opencode-ultracode',options:{resumeInterruptedTools:false}}]}));
  expect((await resolvePluginOptions(context({resumeInterruptedTools:'invalid'}))).options.resumeInterruptedTools).toBe(false);
  await writeFile(join(root,'opencode.json'),JSON.stringify({plugins:[{package:'opencode-ultracode',options:{resumeInterruptedTools:'false'}}]}));
  await expect(resolvePluginOptions(context({resumeInterruptedTools:true}))).rejects.toThrow('RESUME_INTERRUPTED_TOOLS_BOOLEAN');
 }finally{if(previous===undefined)delete process.env.OPENCODE_CONFIG_DIR;else process.env.OPENCODE_CONFIG_DIR=previous;await rm(root,{recursive:true,force:true});}
});
