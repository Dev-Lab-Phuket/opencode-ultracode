import {test,expect} from 'bun:test';
import {OpenCodeAdapter} from '../../src/host/adapter';
test('native attempt has no implicit 2400-poll deadline',async()=>{
 const original=Bun.sleep;let polls=0;
 try{
  Bun.sleep=(async()=>{}) as typeof Bun.sleep;
  const adapter=Object.create(OpenCodeAdapter.prototype) as any;
  adapter.inspect=async()=>({value:++polls>2401?{ok:true,output:'finished',usage:null}:undefined});
  const attempt=adapter.attempt({prepared:{}});
  expect(await attempt.result).toEqual({ok:true,output:'finished',usage:null});expect(polls).toBe(2402);
  adapter.interruptionReasons=new Map([['child','NATIVE_PERMISSION_SUFFIX_DRIFT']]);adapter.inspect=async()=>{throw Error('later generic observation');};const failed=await adapter.attempt({prepared:{sessionId:'child'}}).result;expect(failed.error.message).toBe('NATIVE_PERMISSION_SUFFIX_DRIFT');
 }finally{Bun.sleep=original;}
});

test('inspection failures settle instead of retrying and stagnant observations are bounded',async()=>{
 const adapter=Object.create(OpenCodeAdapter.prototype) as any;adapter.interruptionReasons=new Map();let polls=0;
 adapter.inspect=async()=>{polls++;throw Error('NATIVE_IDENTITY_CONFLICT');};const failed=await adapter.attempt({prepared:{sessionId:'child'}}).result;
 expect(polls).toBe(1);expect(failed.ok).toBe(false);expect(failed.error.code).toBe('RECONCILIATION_UNKNOWN');
 delete adapter.inspect;adapter.observations=new Map();adapter.inspectNative=async()=>({session:{},activity:[],permissions:[],usage:null,value:undefined});
 adapter.config={};const p={sessionId:'child',spec:{stallMs:60000}};const first=await adapter.inspect(p);expect(first.diagnostic).toBeUndefined();expect(first.stalled).toBe(false);adapter.observations.get('child').since-=90000000;
 const state=await adapter.inspect(p);expect(state.diagnostic).toMatchObject({code:'SETTLEMENT_NO_PROGRESS',polls:2,unchangedMs:86400000});expect(state.stalled).toBe(true);
 adapter.inspectNative=async()=>({session:{},activity:[],permissions:[{id:'per_1'}],usage:null,value:undefined});adapter.observations.get('child').since-=90000000;expect((await adapter.inspect(p)).stalled).toBe(false);
 adapter.inspectNative=async()=>({session:{},activity:[],permissions:[],usage:null,value:undefined,progress:'changed'});expect((await adapter.inspect(p)).stalled).toBe(false);
 adapter.inspectNative=async()=>({session:{outcome:'succeeded'},activity:[],permissions:[],usage:null,value:{ok:true}});expect((await adapter.inspect(p)).diagnostic).toBeUndefined();
});
