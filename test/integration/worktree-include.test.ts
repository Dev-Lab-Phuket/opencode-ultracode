import {test,expect} from 'bun:test';
import {mkdtemp,mkdir,writeFile,rm,chmod,stat,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {git} from '../../src/workspaces/git';
import {copyWorktreeIncludes} from '../../src/workspaces/worktree-include';
test('worktree includes intersect gitignored paths, respect pruning and never overwrite',async()=>{
 const root=await mkdtemp(join(tmpdir(),'include-')),repo=join(root,'repo'),target=join(root,'target');
 try{
  await mkdir(repo);await git(repo,'init');await git(repo,'config','user.email','test@example.invalid');await git(repo,'config','user.name','Test');
  await writeFile(join(repo,'.gitignore'),'.env\n*.local\nvendor/\n.claude/\n');
  await writeFile(join(repo,'.worktreeinclude'),'.env\n*.local\n!skip.local\ntracked.txt\n**/config.json\n**/.claude/skills/*.md\n');
  await writeFile(join(repo,'tracked.txt'),'base');await git(repo,'add','.');await git(repo,'commit','-m','base');
  await writeFile(join(repo,'tracked.txt'),'uncommitted source');await writeFile(join(repo,'.env'),'secret');await chmod(join(repo,'.env'),0o600);
  await writeFile(join(repo,'keep.local'),'keep');await writeFile(join(repo,'skip.local'),'skip');
  await mkdir(join(repo,'vendor'));await writeFile(join(repo,'vendor','config.json'),'vendor');
  await mkdir(join(repo,'.claude','skills'),{recursive:true});await writeFile(join(repo,'.claude','skills','x.md'),'skill');
  await git(repo,'worktree','add','--detach',target);
  expect(await copyWorktreeIncludes(repo,target)).toEqual(['.claude/skills/x.md','.env','keep.local']);
  expect(await Bun.file(join(target,'tracked.txt')).text()).toBe('base');expect(await Bun.file(join(target,'skip.local')).exists()).toBe(false);expect(await Bun.file(join(target,'vendor','config.json')).exists()).toBe(false);
  expect((await stat(join(target,'.env'))).mode&0o777).toBe(0o600);
  await writeFile(join(target,'.env'),'edited');expect(await copyWorktreeIncludes(repo,target)).toEqual([]);expect(await Bun.file(join(target,'.env')).text()).toBe('edited');
  await writeFile(join(repo,'.worktreeinclude'),'vendor/**/config.json\n');expect(await copyWorktreeIncludes(repo,target)).toEqual(['vendor/config.json']);
  await writeFile(join(root,'outside'),'outside');await symlink(join(root,'outside'),join(repo,'escape.local'));await writeFile(join(repo,'.worktreeinclude'),'escape.local\n');
  await expect(copyWorktreeIncludes(repo,target)).rejects.toThrow('WORKTREE_INCLUDE_ESCAPE');expect(await Bun.file(join(target,'escape.local')).exists()).toBe(false);
  await rm(join(repo,'.worktreeinclude'));expect(await copyWorktreeIncludes(repo,target)).toEqual([]);
 }finally{await rm(root,{recursive:true,force:true});}
});
