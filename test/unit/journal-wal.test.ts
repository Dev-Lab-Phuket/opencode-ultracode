import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtemp,rm,stat,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../../src/storage/store';
async function fixture(fn:(root:string)=>Promise<void>){const root=await mkdtemp(join(tmpdir(),'uc-wal-'));try{await fn(root);}finally{await rm(root,{recursive:true,force:true});}}
const insert=(store:Store,id:string)=>store.transaction(()=>store.db.query('INSERT INTO runs(id,identity,snapshot,state) VALUES(?,?,?,?)').run(id,'h','{}','running'));
test('journal runs in WAL mode with durable commits and private side files',()=>fixture(async root=>{
 const store=await Store.open(root,join(root,'data'));store.acquire();
 try{
  expect(store.wal).toBe(true);
  expect(store.db.query('PRAGMA journal_mode').get()).toEqual({journal_mode:'wal'});
  expect(store.db.query('PRAGMA synchronous').get()).toEqual({synchronous:2});
  insert(store,'r1');
  for(const suffix of ['','-wal','-shm'])expect((await stat(join(store.root,'journal.sqlite'+suffix))).mode&0o777).toBe(0o600);
 }finally{store.release();store.close();}
}));
test('commits no longer create and delete a rollback journal file',()=>fixture(async root=>{
 const store=await Store.open(root,join(root,'data'));store.acquire();
 try{
  for(let i=0;i<50;i++){insert(store,'r'+i);expect((await readdir(store.root)).filter(name=>name.endsWith('-journal'))).toEqual([]);}
 }finally{store.release();store.close();}
}));
test('an existing rollback-journal store converts to WAL and keeps its data',()=>fixture(async root=>{
 let store=await Store.open(root,join(root,'data'));store.acquire();insert(store,'kept');store.release();store.close();
 const path=join(store.root,'journal.sqlite');const legacy=new Database(path);legacy.exec('PRAGMA journal_mode=DELETE');legacy.close();
 store=await Store.open(root,join(root,'data'));store.acquire();
 try{expect(store.db.query('PRAGMA journal_mode').get()).toEqual({journal_mode:'wal'});expect(store.get('kept').state).toBe('running');}finally{store.release();store.close();}
}));
test('commits survive an unclean exit and close leaves every write in the database file',()=>fixture(async root=>{
 const store=await Store.open(root,join(root,'data'));store.acquire();insert(store,'before-crash');
 // A second connection sees the commit through the log before any checkpoint, as a restarted process would.
 const reader=new Database(join(store.root,'journal.sqlite'),{readonly:true});
 try{expect(reader.query("SELECT state FROM runs WHERE id='before-crash'").get()).toEqual({state:'running'});}finally{reader.close();}
 store.release();store.close();
 expect((await stat(join(store.root,'journal.sqlite-wal')).catch(()=>({size:0}))).size).toBe(0);
 const reopened=await Store.open(root,join(root,'data'));reopened.acquire();
 try{expect(reopened.get('before-crash').state).toBe('running');}finally{reopened.release();reopened.close();}
}));
