import {test,expect} from 'bun:test';
import {nativeOptions} from '../../src/host/run';
import type {Context} from '@opencode/plugin/promise/plugin';
for(const level of ['role','session','agent','host','none'])test('model fallback: '+level,async()=>{
 const has=(name:string)=>['role','session','agent','host'].indexOf(level)<=['role','session','agent','host'].indexOf(name)&&level!=='none';
 const ctx={options:{roles:{reader:{model:level==='role'?'role/model':undefined}}},session:{get:async()=>({agent:'lead',...(has('session')?{model:{providerID:'session',id:'model'}}:{})})},agent:{get:async({agentID}:any)=>({data:agentID==='lead'&&has('agent')?{model:{providerID:'agent',id:'model'}}:{}}),transform:async()=>({dispose:async()=>{}})},model:{transform:async(fn:any)=>{fn({default:{get:()=>has('host')?{providerID:'host',modelID:'model'}:undefined}});return {dispose:async()=>{}};}}} as unknown as Context;
 const config=await nativeOptions(ctx,'origin');if(level==='none')expect(config.models.reader).toBeUndefined();else expect(config.models.reader).toBe(level+'/model');
});
test('an unused role without a model does not block configured roles',async()=>{const ctx={options:{roles:{writer:{model:'configured/model'}}},session:{get:async()=>({})},agent:{get:async()=>({data:{}}),transform:async()=>({dispose:async()=>{}})}} as unknown as Context;const config=await nativeOptions(ctx,'origin');expect(config.models.writer).toBe('configured/model');expect(config.models.reader).toBeUndefined();});
