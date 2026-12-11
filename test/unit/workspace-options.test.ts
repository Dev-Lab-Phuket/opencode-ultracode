import {test,expect} from 'bun:test';
import {mkdtemp,mkdir,writeFile,rm,realpath,symlink} from 'node:fs/promises';
import {tmpdir,homedir} from 'node:os';
import {join} from 'node:path';
import {git} from '../../src/workspaces/git';
import {validateWorkspacePlacement} from '../../src/workspaces/invoking';
test('workspace placement resolves linked worktrees and refuses unrelated directories',async()=>{const root=await mkdtemp(join(tmpdir(),'uc-placement-'));try{const repo=join(root,'repo'),tree=join(root,'tree');await mkdir(repo);await git(repo,'init');await git(repo,'-c','user.name=Fixture','-c','user.email=fixture@example.com','commit','--allow-empty','-m','fixture');await mkdir(join(repo,'sub'));await git(repo,'worktree','add','-b','linked',tree);expect((await validateWorkspacePlacement(tree,repo)).directory).toBe(await realpath(tree));expect((await validateWorkspacePlacement('sub',repo)).directory).toBe(await realpath(join(repo,'sub')));await expect(validateWorkspacePlacement(root,repo)).rejects.toThrow('same repository');}finally{await rm(root,{recursive:true,force:true});}});
