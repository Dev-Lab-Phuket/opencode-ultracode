import {test,expect} from 'bun:test';
import {classifyLimit,resetTime,validateLimitOptions} from '../../src/host/limits';
const now=1793100000000;
test('provider limits classify only settled retryable provider envelopes',()=>{
 for(const type of ['provider.rate-limit','provider.quota'])expect(classifyLimit({type,status:429,message:'limit',retryAfterMs:7000},'p','m',0,now)?.resetAt).toBe(now+7000);
 for(const status of [502,503,529])expect(classifyLimit({type:'provider.internal',status},'p','m',1,now)?.resetAt).toBe(now+300000);
 for(const type of ['provider.auth','provider.invalid','other'])expect(classifyLimit({type,status:429},'p','m',0,now)).toBeUndefined();
 expect(classifyLimit({type:'provider.internal',status:500},'p','m',0,now)).toBeUndefined();
});
test('reset formats, nested JSON fields, precedence and malformed fallback',()=>{
 const at=1793102400000,iso=new Date(at).toISOString();
 for(const key of ['resets_at','reset_at','reset','resetsAt'])for(const value of [at,at/1000,String(at/1000),iso])expect(classifyLimit({type:'provider.quota',response:{body:JSON.stringify({error:{[key]:value}})}},'p','m',0,now)?.resetAt).toBe(at);
 expect(classifyLimit({type:'provider.quota',response:{body:'{"retry_after":3}'}},'p','m',0,now)?.resetAt).toBe(now+3000);
 expect(classifyLimit({type:'provider.quota',message:'Resets at '+iso,response:{body:'bad'}},'p','m',0,now)?.resetAt).toBe(at);
 expect(classifyLimit({type:'provider.quota',message:'limit',response:{body:'bad'}},'p','m',0,now)?.resetAt).toBe(now+60000);
 expect(classifyLimit({type:'provider.quota',retryAfterMs:7000,response:{body:JSON.stringify({reset:at})}},'p','m',0,now)?.resetAt).toBe(now+7000);
 expect(resetTime(-1,now)).toBeUndefined();expect(resetTime('invalid',now)).toBeUndefined();
});
test('limit configuration bounds',()=>{expect(validateLimitOptions()).toEqual({limitWaits:2,limitHorizonMs:86400000});for(const v of [-1,11,1.5,'2',null])expect(()=>validateLimitOptions(v)).toThrow();for(const v of [0,-1,1.5,'1',Infinity])expect(()=>validateLimitOptions(2,v)).toThrow();expect(validateLimitOptions(0,1).limitWaits).toBe(0);});
