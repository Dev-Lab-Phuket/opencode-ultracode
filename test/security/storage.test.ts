import {expect,test} from 'bun:test';import {mkdtemp,mkdir,symlink,rm} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';import {Store} from '../../src/storage/store';
test('storage symlink root refuses and journal quota rollback is atomic',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-sec-storage-'));try{
  await mkdir(join(root,'actual'));await symlink(join(root,'actual'),join(root,'link'));await expect(Store.open(root,join(root,'link'))).rejects.toThrow('STORAGE_SYMLINK');
  const store=await Store.open(root,join(root,'safe'),{journal:200,artifacts:10});store.acquire();
  store.transaction(()=>store.db.query('INSERT INTO runs(id,identity,snapshot,state) VALUES(?,?,?,?)').run('r','h','{}','running'));
  expect(()=>store.transaction(()=>{store.db.query('UPDATE runs SET calls=1 WHERE id=?').run('r');store.event('r','TooLarge',{text:'x'.repeat(200)});})).toThrow('JOURNAL_QUOTA');expect(store.get('r').calls).toBe(0);expect(store.get('r').seq).toBe(0);
  await expect(store.artifact('r','x'.repeat(20))).rejects.toThrow('ARTIFACT_QUOTA');store.close();
 }finally{await rm(root,{recursive:true,force:true});}
});
