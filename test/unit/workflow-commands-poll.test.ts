import {expect,test} from 'bun:test';
import {mkdtemp,mkdir,writeFile,rm,utimes} from 'node:fs/promises';
import {join} from 'node:path';import {tmpdir} from 'node:os';
import {workflowSignature,discoverWorkflows} from '../../src/library/workflows';
import {installWorkflowCommands} from '../../src/library/commands';
import {RSS_SAMPLE_MS} from '../../src/runtime/runner';

test('workflow signature changes on add, edit and remove, and is stable otherwise',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-sig-'));const dir=join(root,'.opencode','workflows');
 try{
  const dirs=[dir,join(root,'global','workflows')];const empty=await workflowSignature(dirs);expect(await workflowSignature(dirs)).toBe(empty);
  await mkdir(dir,{recursive:true});const created=await workflowSignature(dirs);expect(created).not.toBe(empty);
  await writeFile(join(dir,'one.js'),'return 1;');const added=await workflowSignature(dirs);expect(added).not.toBe(created);expect(await workflowSignature(dirs)).toBe(added);
  await writeFile(join(dir,'one.js'),'return 22;');const edited=await workflowSignature(dirs);expect(edited).not.toBe(added);
  // Same size, new contents: the modification time still changes the signature.
  await writeFile(join(dir,'one.js'),'return 33;');await utimes(join(dir,'one.js'),new Date(),new Date(Date.now()+5000));expect(await workflowSignature(dirs)).not.toBe(edited);
  await writeFile(join(dir,'notes.txt'),'ignored');const withText=await workflowSignature(dirs);
  await rm(join(dir,'one.js'));expect(await workflowSignature(dirs)).not.toBe(withText);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('the saved-workflow poll reads and lints workflows only when a file changed',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-poll-'));const dir=join(root,'.opencode','workflows');await mkdir(dir,{recursive:true});
 const previous=process.env.OPENCODE_CONFIG_DIR;process.env.OPENCODE_CONFIG_DIR=join(root,'config');
 let transforms=0;const names:string[][]=[];
 const ctx={location:{directory:root},command:{transform:async(fn:any)=>{transforms++;const added:string[]=[];fn({add:(entry:any)=>added.push(entry.name)});names.push(added);return {dispose:async()=>{}};},reload:async()=>{}},session:{}} as never;
 let discoveries=0;const installed=await installWorkflowCommands(ctx,async directories=>{discoveries++;return discoverWorkflows(directories);});
 try{
  expect(transforms).toBe(1);expect(discoveries).toBe(1);const builtins=names[0]!.length;expect(builtins).toBe((await discoverWorkflows([dir,join(root,'config','workflows')])).workflows.length);
  // Unchanged files for 2.5 s: no discovery (a read and lint of every workflow) and no new registration.
  await Bun.sleep(2500);expect(discoveries).toBe(1);expect(transforms).toBe(1);
  await writeFile(join(dir,'fresh-one.js'),'export const meta = {"name":"fresh-one","description":"d"};\nreturn 1;');
  for(let i=0;i<40&&transforms<2;i++)await Bun.sleep(100);
  expect(transforms).toBe(2);expect(discoveries).toBe(2);expect(names[1]).toContain('fresh-one');
 }finally{await installed.dispose();if(previous===undefined)delete process.env.OPENCODE_CONFIG_DIR;else process.env.OPENCODE_CONFIG_DIR=previous;await rm(root,{recursive:true,force:true});}
},15000);

test('worker RSS is sampled at most five times a second',()=>{expect(RSS_SAMPLE_MS).toBe(200);});
