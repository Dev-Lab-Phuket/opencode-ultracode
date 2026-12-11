import {test,expect} from 'bun:test';
import type {Context} from '@opencode/plugin/promise/plugin';
import type {ControlService} from '../../src/control/service';
import {runNative} from '../../src/host/run';
for(const override of [false,true])test('native run inherits current session models and overrides roles '+override,async()=>{
 let captured:any;const ctx={options:{...(override?{roles:{reviewer:{model:'other/review'}}}:{})},agent:{transform:async()=>({dispose:async()=>{}}),get:async()=>({data:{}})},session:{get:async()=>({location:{directory:process.cwd()},model:{providerID:'local',id:'current'}})}} as unknown as Context;
 const service={store:{db:{query:()=>({get:()=>null})}},run:async(input:unknown)=>{captured=input;return 'started';}} as unknown as ControlService;
 expect(await runNative(ctx,service,'origin',{source:'return 1;'})).toBe('started');expect(captured.models).toEqual({reader:'local/current',writer:'local/current',reviewer:override?'other/review':'local/current',verifier:'local/current'});expect(captured.rules).toEqual([{action:'*',resource:'*',effect:'allow'}]);expect(captured.origin).toBe('origin');
// runNative resolves the real Git workspace (about 0.3 s alone); the default 5 s timed out under heavy machine load.
},20000);
