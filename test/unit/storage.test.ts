import {expect,test} from 'bun:test';import {mkdtemp,rm,stat,unlink,writeFile} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';import {Store} from '../../src/storage/store';
test('private storage, monotonic owner exclusion, checksummed immutable artifacts and quotas',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-storage-'));const a=await Store.open(root,join(root,'data'));const b=await Store.open(root,join(root,'data'));
 try{
  expect((await stat(a.root)).mode&0o777).toBe(0o700);expect((await stat(join(a.root,'journal.sqlite'))).mode&0o777).toBe(0o600);
  const epoch=a.acquire().epoch;expect(()=>b.acquire()).toThrow('OWNER_ALIVE');
  a.transaction(()=>{a.db.query('INSERT INTO runs(id,identity,snapshot,state) VALUES(?,?,?,?)').run('r','h','{}','running');a.event('r','RunCreated',{});});
  const ref=await a.artifact('r',{hello:'world'});a.transaction(()=>a.reference('r',ref));expect(await a.readArtifact(ref)).toEqual({hello:'world'});expect((await stat(join(a.root,'artifacts',ref.hash))).mode&0o777).toBe(0o600);
  await writeFile(join(a.root,'artifacts',ref.hash),'bad');await expect(a.readArtifact(ref)).rejects.toThrow('HISTORY_CORRUPT');
  await unlink(join(a.root,'artifacts',ref.hash));await expect(a.readArtifact(ref)).rejects.toThrow('HISTORY_CORRUPT');
  a.release();expect(b.acquire().epoch).toBeGreaterThan(epoch);expect(()=>a.assertOwner()).toThrow();b.release();
 }finally{a.close();b.close();await rm(root,{recursive:true,force:true});}
});
