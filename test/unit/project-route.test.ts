import {expect,test} from 'bun:test';
import {projectRoute,createLocationRequests} from '../../src/host/project-route';
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done;});return {promise,resolve};};
const fixture=()=>projectRoute<{version:number}>('test-route-'+crypto.randomUUID());

test('location disposal drains admitted work before teardown and refuses queued requests',async()=>{
 const route=fixture(),location=createLocationRequests(),held=deferred();route.publish({version:1});let effects=0,closed=false;
 const admitted=route.run(()=>location.run(async()=>{await held.promise;effects++;return 1;}));
 const closing=location.close().then(()=>{closed=true;});await Promise.resolve();expect(closed).toBe(false);
 await expect(route.run(()=>location.run(()=>{effects++;}))).rejects.toThrow();
 held.resolve();expect(await admitted).toBe(1);await closing;expect(closed).toBe(true);expect(effects).toBe(1);
 const second=createLocationRequests(),unlock=route.prepare()!;
 const queued=route.run(()=>second.run(()=>{effects++;})).catch(error=>error);
 await second.close();unlock();expect(await queued).toBeInstanceOf(Error);expect(effects).toBe(1);
});

test('failed location request still releases a waiting disposer',async()=>{
 const location=createLocationRequests(),held=deferred();
 const pending=location.run(async()=>{await held.promise;throw Error('FAILED_REQUEST');}).catch(error=>error);
 const closing=location.close();held.resolve();expect((await pending).message).toBe('FAILED_REQUEST');await closing;
 await expect(location.run(()=>1)).rejects.toThrow();
});

test('handover cannot retire an admitted request; idle completion permits takeover without replay',async()=>{
 const route=fixture(),held=deferred();route.publish({version:1});let calls=0;
 const running=route.run(async endpoint=>{calls++;await held.promise;return endpoint.version;});
 expect(route.prepare()).toBeUndefined();const idle=deferred();route.whenIdle(()=>idle.resolve());held.resolve();
 expect(await running).toBe(1);await idle.promise;const unlock=route.prepare();expect(unlock).toBeDefined();route.publish({version:2});unlock!();
 expect(await route.run(endpoint=>endpoint.version)).toBe(2);expect(calls).toBe(1);
});

test('requests queued during handover execute once against the ready successor',async()=>{
 const route=fixture();route.publish({version:1});const unlock=route.prepare();expect(unlock).toBeDefined();let calls=0;
 const waiting=route.run(endpoint=>{calls++;return endpoint.version;});await Promise.resolve();expect(calls).toBe(0);
 route.publish({version:2});unlock!();expect(await waiting).toBe(2);expect(calls).toBe(1);
});

test('failed preparation reopens original route and preserves queued requests',async()=>{
 const route=fixture();route.publish({version:1});const unlock=route.prepare();expect(unlock).toBeDefined();
 const waiting=route.run(endpoint=>endpoint.version);unlock!();expect(await waiting).toBe(1);
 expect(await route.run(endpoint=>endpoint.version)).toBe(1);
});

test('a partly applied request failure releases admission but is never retried',async()=>{
 const route=fixture();route.publish({version:1});let effects=0;
 await expect(route.run(async()=>{effects++;throw Error('AFTER_EFFECT');})).rejects.toThrow('AFTER_EFFECT');
 const unlock=route.prepare();expect(unlock).toBeDefined();route.publish({version:2});unlock!();expect(effects).toBe(1);
 expect(await route.run(endpoint=>endpoint.version)).toBe(2);
});

test('idle notification registered after the final request settles is not lost',async()=>{
 const route=fixture(),held=deferred();route.publish({version:1});
 const request=route.run(async()=>{await held.promise;});expect(route.prepare()).toBeUndefined();held.resolve();await request;
 const idle=deferred();route.whenIdle(()=>idle.resolve());await idle.promise;
 const unlock=route.prepare();expect(unlock).toBeDefined();unlock!();
},2000);

test('synchronous handler failures release admission too',async()=>{
 const route=fixture();route.publish({version:1});
 await expect(route.run(()=>{throw Error('SYNC_FAILURE');})).rejects.toThrow('SYNC_FAILURE');
 const unlock=route.prepare();expect(unlock).toBeDefined();unlock!();
});

test('disposed candidates cannot promote and old teardown cannot clear the successor',async()=>{
 const route=fixture(),held=deferred(),first={version:1},next={version:2};route.publish(first);let promotions=0;
 const request=route.run(async()=>{await held.promise;});const cancel=route.whenIdle(()=>{promotions++;});cancel();held.resolve();await request;expect(promotions).toBe(0);
 route.publish(next);route.clear(first);expect(await route.run(endpoint=>endpoint.version)).toBe(2);
 route.clear(next);await expect(route.run(endpoint=>endpoint.version)).rejects.toThrow('ULTRACODE_SERVICE_UNAVAILABLE');
});

test('route lookup survives repeated generations and does not cross project roots',async()=>{
 const root='test-route-'+crypto.randomUUID(),old=projectRoute<{version:number}>(root),other=fixture();old.publish({version:1});other.publish({version:99});
 for(const version of [2,3]){const current=projectRoute<{version:number}>(root);expect(current).toBe(old);const unlock=current.prepare();expect(unlock).toBeDefined();current.publish({version});unlock!();expect(await old.run(endpoint=>endpoint.version)).toBe(version);}
 expect(await other.run(endpoint=>endpoint.version)).toBe(99);
});
