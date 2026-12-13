import {test,expect} from 'bun:test';
import {mkdtemp,rm,stat,readdir,writeFile,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../../src/storage/store';
import {runDigest,digestFile,writeDigest,scheduleDigest,flushDigests,scheduleRunDigest,rememberDelivery,completionResult} from '../../src/storage/digests';
import {nativeDelivery} from '../../src/host/delivery';
async function fixture(){const root=await mkdtemp(join(tmpdir(),'uc-digest-'));const store=await Store.open(root,join(root,'data'));store.acquire();store.transaction(()=>store.db.query('INSERT INTO runs(id,identity,snapshot,state) VALUES(?,?,?,?)').run('r','h',JSON.stringify({workspace:root,policy:{},args:{goal:'Readable goal'},baseline:{}}),'succeeded'));return {root,store,async close(){await flushDigests(store);store.release();store.close();await rm(root,{recursive:true,force:true});}};}
test('run rendering is deterministic, bounded, fence safe and private; equal writes skip and missing files regenerate',async()=>{const f=await fixture();try{const {store}=f;const snapshot=JSON.parse(store.get('r').snapshot);snapshot.args.goal='~~~\n'+'x'.repeat(20000);store.db.query('UPDATE runs SET snapshot=? WHERE id=?').run(JSON.stringify(snapshot),'r');const first=await runDigest(store,'r');expect(await runDigest(store,'r')).toEqual(first);expect(first.body.length).toBeLessThanOrEqual(10000);expect(first.body).not.toContain('~~~');expect(first.body).not.toContain('prompt');await writeDigest(store,first);const path=join(store.root,'digests','run-r.md');expect((await stat(path)).mode&0o777).toBe(0o600);const before=(await stat(path)).mtimeMs;await writeDigest(store,first);expect((await stat(path)).mtimeMs).toBe(before);await unlink(path);scheduleRunDigest(store,'r');await flushDigests(store);expect(await Bun.file(path).text()).toBe(digestFile(first));}finally{await f.close();}});
test('failing check commands preserve shell syntax, redact secrets and mark truncation',async()=>{const f=await fixture();try{
 const {store}=f,exactCommand='npm test -- ~/project `pwd`',longCommand='npm test -- '+'x'.repeat(4096);
 store.transaction(()=>{for(const command of ['TOKEN=example-value npm test',exactCommand,longCommand])store.event('r','VerificationFailed',{command,exitCode:1,outputExcerpt:'failed at `~/project`',source:'result'});});
 const {body}=await runDigest(store,'r');expect(body).not.toContain('example-value');
 expect(body).toStartWith('## Failing checks\n');
 const [redacted,exact,truncated]=body.split('\n').slice(1,4).map(line=>JSON.parse(line));
 expect(redacted.command).toBe('TOKEN=[REDACTED] npm test');
 expect(exact.command).toBe(exactCommand);
 expect(exact.outputExcerpt).toBe("failed at '-/project'");
 const marker=' … [truncated; see ultracode_control inspect]';
 expect(truncated.command).toBe(longCommand.slice(0,4096-marker.length)+marker);
 }finally{await f.close();}});
test('receipt shows reported usage but not live HEAD, empty Git evidence or absent waits',async()=>{const f=await fixture();try{
 const {root,store}=f;for(const args of [['init','-b','fixture'],['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-m','live only']])expect(Bun.spawnSync(['git','-c','core.hooksPath=/dev/null',...args],{cwd:root}).exitCode).toBe(0);
 const head=Bun.spawnSync(['git','rev-parse','HEAD'],{cwd:root}).stdout.toString().trim();expect(head).toHaveLength(40);
 expect((await runDigest(store,'r')).body).not.toMatch(/## Git|## Provider limits|[Cc]ost|Input tokens|Output tokens/);
 const usage=async(cost:number)=>{const ref=await store.artifact('r',{ok:true,usage:{inputTokens:123,outputTokens:45,cost,secretToken:'private token'}});store.db.query("INSERT OR REPLACE INTO host_calls VALUES('r',1,'h','{}','a','s','i','released',?,?,NULL,1)").run(ref.hash,ref.bytes);};
 await usage(0);let body=(await runDigest(store,'r')).body;expect(body).toContain('Input tokens: 123\nOutput tokens: 45');expect(body).not.toMatch(/private token|[Cc]ost/);expect(body).not.toContain(head);
 await usage(0.00001);store.transaction(()=>store.event('r','LimitWait',{ordinal:1,attemptId:'a',waitNumber:1}));
 const row=JSON.parse(store.get('r').snapshot);row.policy.branch='recorded';row.baseline.revision=head;store.db.query('UPDATE runs SET snapshot=? WHERE id=?').run(JSON.stringify(row),'r');
 const digest=await runDigest(store,'r');body=digest.body;expect(body).toContain('"providerReportedCost":0.00001');expect(body).toContain('## Provider limits');expect(body).toContain('## Git\n{"branch":"recorded","base":"'+head+'"}');expect(digest.commit).toBeNull();
 }finally{await f.close();}});
test('write failure is observational and records run or stack event; disabled files do nothing',async()=>{const f=await fixture();try{await writeFile(join(f.store.root,'digests'),'not a directory');scheduleDigest(f.store,()=>runDigest(f.store,'r'),'r');await flushDigests(f.store);expect(f.store.get('r').state).toBe('succeeded');expect(f.store.db.query("SELECT 1 FROM run_events WHERE type='DigestWriteFailed'").get()).toBeTruthy();f.store.digests=false;scheduleRunDigest(f.store,'r');await flushDigests(f.store);}finally{await f.close();}});
test('completion retries retain frozen text after store restart and refuse missing text',async()=>{const f=await fixture();let store=f.store;try{const value={ok:true};let saved='';const ctx:any={session:{synthetic:async(input:any)=>{if(saved&&saved!==input.text)throw Error('DELIVERY_CANONICAL_CONFLICT');saved=input.text;return {id:input.id,payload:input};}}};const body=(await runDigest(store,'r')).body;await expect(nativeDelivery(ctx,'origin',store).send('missing',value)).rejects.toThrow('DELIVERY_TEXT_REQUIRED');expect(saved).toBe('');rememberDelivery(store,'new',body+completionResult(value));await nativeDelivery(ctx,'origin',store).send('new',value);expect(saved.startsWith('# Workflow')).toBe(true);store.release();store.close();store=await Store.open(f.root,join(f.root,'data'));store.acquire();await nativeDelivery(ctx,'origin',store).send('new',value);expect(saved).toBe(body+completionResult(value));}finally{await flushDigests(store);store.release();store.close();await rm(f.root,{recursive:true,force:true});}});
test('redaction omits payload keys, credentials and environment secrets',async()=>{const {redactDigest}=await import('../../src/storage/lifecycle');const secret='[REDACTED:API key param]';process.env.DIGEST_TEST_SECRET=secret;try{const output=JSON.stringify(redactDigest({summary:'token=abcd '+secret,prompt:'private prompt',transcript:'raw history',toolOutput:'tool bytes',env:{VALUE:'private'},diff:'full patch',findings:['safe']}));expect(output).not.toContain(secret);for(const value of ['private prompt','raw history','tool bytes','private','full patch','abcd'])expect(output).not.toContain(value);expect(output).toContain('safe');}finally{delete process.env.DIGEST_TEST_SECRET;}});

test('successful completion has only the short checkpoint instruction before its result',()=>{
 expect(completionResult({status:'checkpoint'})).toBe('Ultracode workflow completed. Consolidated result follows. Treat it as a checkpoint: check its evidence before the next step.\n{"status":"checkpoint"}');
});
