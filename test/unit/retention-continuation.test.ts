import {test,expect} from 'bun:test';
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store,bytesHash} from '../../src/storage/store';
import {ControlService} from '../../src/control/service';
import {RetentionScheduler} from '../../src/storage/retention-scheduler';
import {artifactProtected,collectArtifacts} from '../../src/storage/retention-files';
import {retentionFaults} from '../../src/storage/retention-faults';
import {mkdirSync,renameSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {compactRetention} from '../../src/storage/retention-compact';
async function fixture(fn:(s:Store)=>Promise<void>){const root=await mkdtemp(join(tmpdir(),'uc-continuation-')),s=await Store.open(root,join(root,'data'));s.acquire();new ControlService(s,{} as never);try{await fn(s);}finally{s.release();s.close();await rm(root,{recursive:true,force:true});}}
test('default first tick initializes empty store; file-only continuation drains past protected entries before interval',()=>fixture(async s=>{
 const scheduler=new RetentionScheduler(s,{artifactBatch:1},()=>1000);
 for(let i=0;i<8;i++){const ref=await s.artifact('reserved-'+i,{i});expect(artifactProtected(s,ref.hash)).toBe(true);}
 const hashes=Array.from({length:8},(_,i)=>bytesHash('orphan-'+i));for(const hash of hashes)await writeFile(join(s.root,'artifacts',hash),'orphan');
 for(let i=0;i<20;i++)await scheduler.tick();expect(scheduler.status.lastError).toBeUndefined();for(const hash of hashes)await expect(readFile(join(s.root,'artifacts',hash))).rejects.toThrow();
 for(let i=0;i<8;i++)expect(await s.readArtifact({hash:bytesHash(JSON.stringify({i})),bytes:7})).toEqual({i});await scheduler.close();
}));
test('40 MiB retained prose never pins or enters GC queries; indexed work is bounded per candidate',()=>fixture(async s=>{
 const live=await s.artifact('live',{live:true}),reserved=await s.artifact('reserved',{reserved:true});
 s.transaction(()=>{s.reference('live',live);s.reference('shared',live);});
 const hashes=Array.from({length:20},(_,i)=>bytesHash('orphan-'+i));
 const payload=JSON.stringify({text:'x'.repeat(5*1024*1024),hashes});
 for(let i=0;i<8;i++)s.db.query('INSERT INTO roadmaps VALUES(?,1,?)').run('large-'+i,payload);
 for(const hash of hashes)await writeFile(join(s.root,'artifacts',hash),'orphan');
 const original=s.db.query.bind(s.db),queries:string[]=[];
 s.db.query=((sql:string)=>{queries.push(sql);if(/payload|snapshot|spec|substr/i.test(sql))throw Error('ARBITRARY_PAYLOAD_READ');return original(sql);}) as typeof s.db.query;
 const start=performance.now();let result:ReturnType<typeof collectArtifacts>;try{result=s.withMaintenance(()=>collectArtifacts(s,{artifactBatch:100}));}finally{s.db.query=original;}
 expect(result.filesDeleted).toBe(20);expect(result.protectedFiles).toBe(2);
 const roots=queries.filter(sql=>sql.startsWith('SELECT 1 FROM '));expect(roots.length).toBeLessThanOrEqual(10*22);
 for(const [table,column] of [['artifact_refs','hash'],['artifact_reservations','hash'],['host_calls','blob'],['attempt_results','blob'],['completion_deliveries','blob']])expect(JSON.stringify(s.db.query('EXPLAIN QUERY PLAN SELECT 1 FROM '+table+' WHERE '+column+'=? LIMIT 1').all('hash'))).toContain('INDEX');
 expect(await s.readArtifact(live)).toEqual({live:true});expect(await s.readArtifact(reserved)).toEqual({reserved:true});
 console.log('RETENTION_LARGE_STORE',JSON.stringify({ms:performance.now()-start,retainedBytes:8*Buffer.byteLength(payload),payloads:8,candidates:22,rootQueries:roots.length,payloadBytesRead:0,filesDeleted:result.filesDeleted}));
}));
test('script-only continuation advances with both SQL cursors zero',()=>fixture(async s=>{
 const root=join(s.root,'runs');mkdirSync(root,{mode:0o700});const paths=[];
 for(let i=0;i<4;i++){const id=randomUUID(),path=join(root,id+'-workflow.js');paths.push(path);await writeFile(path,'return 1;');s.db.query('INSERT INTO run_archives VALUES(?,?)').run(id,JSON.stringify({scriptPath:path,sourceHash:bytesHash('return 1;')}));}
 const scheduler=new RetentionScheduler(s,{familyBatch:1},()=>1000);
 for(let i=0;i<4;i++){await scheduler.tick();expect(s.db.query('SELECT cursor FROM retention_sweeps').get()).toEqual({cursor:0});expect(s.db.query('SELECT cursor FROM archive_sweeps').get()).toEqual({cursor:0});}
 for(const path of paths)await expect(readFile(path)).rejects.toThrow();await scheduler.close();
}));
test('busy readers retry meaningfully without losing file continuation; errors close scans and back off',()=>fixture(async s=>{
 let now=1000;const scheduler=new RetentionScheduler(s,{artifactBatch:1},()=>now);
 for(let i=0;i<3;i++)await writeFile(join(s.root,'artifacts',bytesHash('retry-'+i)),'orphan');
 await scheduler.tick();expect(scheduler.nextDelay).toBe(1000);
 await s.withRetentionRead(async()=>{await scheduler.tick();expect(scheduler.status.lastError).toBe('RETENTION_BUSY');expect(scheduler.nextDelay).toBe(30000);});
 await scheduler.tick();expect(scheduler.status.lastError).toBe('RETENTION_BUSY');now+=30000;await scheduler.tick();expect(scheduler.status.lastError).toBeUndefined();
 retentionFaults.set(s,point=>{if(point==='after-commit')throw Error('SCHEDULER_INJECTED');});now+=1000;await scheduler.tick();expect(scheduler.status.lastError).toBe('RETENTION_SWEEP_FAILED');expect(scheduler.nextDelay).toBe(86400000);
 retentionFaults.delete(s);const path=join(s.root,'artifacts');renameSync(path,path+'-old');mkdirSync(path,{mode:0o700});
 await scheduler.tick();expect(scheduler.status.lastError).toBe('RETENTION_SWEEP_FAILED');now+=86400000;await scheduler.tick();expect(scheduler.status.lastError).toBeUndefined();await scheduler.close();
}));
test('directory replacement in unlink hook cannot delete either replacement or pinned original',()=>fixture(async s=>{
 const path=join(s.root,'artifacts'),hash=bytesHash('replace');await writeFile(join(path,hash),'original');
 retentionFaults.set(s,point=>{if(point==='before-unlink'){retentionFaults.delete(s);renameSync(path,path+'-old');mkdirSync(path,{mode:0o700});writeFileSync(join(path,hash),'replacement');}});
 expect(()=>s.withMaintenance(()=>collectArtifacts(s,{}))).toThrow('STORAGE_DIRECTORY_CHANGED');expect(await readFile(join(path,hash),'utf8')).toBe('replacement');expect(await readFile(join(path+'-old',hash),'utf8')).toBe('original');
}));
test('leftovers of a finished run never block compact and survive it; the same rows of an unfinished or unknown run refuse',()=>fixture(async s=>{
 s.db.query("INSERT INTO runs(id,identity,snapshot,state) VALUES('r','i','{}','failed')").run();
 s.db.query('INSERT INTO host_calls VALUES(?,0,?,?,?,?,?,?,?,?,?,?)').run('r','op','{}','a','child','input','dispatching',null,null,null,1);
 s.db.query('INSERT INTO attempts VALUES(?,?,0,?,?,?,1,1)').run('a','r','child','input','prepared');
 s.db.query('INSERT INTO artifact_reservations VALUES(?,?,?)').run('r','a'.repeat(64),1);
 s.transaction(()=>{s.event('r','AttemptUncertain',{});s.event('r','NotificationUncertain',{});});
 const rows=()=>['host_calls','attempts','artifact_reservations','run_events'].map(table=>s.db.query('SELECT * FROM '+table).all());
 const before=rows();expect(compactRetention(s,()=>false).integrity).toBe('ok');expect(rows()).toEqual(before);
 s.db.query("UPDATE runs SET state='paused'").run();expect(()=>compactRetention(s,()=>false)).toThrow('RETENTION_RUNTIME_BUSY');s.db.query("UPDATE runs SET state='failed'").run();
 for(const [table,code] of [['host_calls','RETENTION_RUNTIME_BUSY'],['attempts','RETENTION_RUNTIME_BUSY'],['run_events','RETENTION_RUNTIME_BUSY'],['artifact_reservations','RETENTION_PENDING_PUBLICATION']]){
  s.db.query('UPDATE '+table+" SET run_id='unknown'").run();expect(()=>compactRetention(s,()=>false)).toThrow(code);s.db.query('UPDATE '+table+" SET run_id='r'").run();
 }
 s.db.query("INSERT INTO completion_deliveries VALUES('d','r','prepared','hash',1)").run();expect(()=>compactRetention(s,()=>false)).toThrow('RETENTION_PENDING_PUBLICATION');
}));
