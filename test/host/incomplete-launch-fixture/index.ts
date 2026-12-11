import {Plugin,Model,Provider} from '@opencode/plugin';
import {setupServer,PLUGIN_ID} from '../../../src/server';
import type {ControlService} from '../../../src/control/service';

export default Plugin.define({id:PLUGIN_ID,async setup(ctx){
 const provider=Provider.ID.make('control-fixture');
 await ctx.provider.transform(editor=>editor.add({info:{...Provider.Info.empty(provider),name:'Incomplete launch local fixture',activation:'enabled',package:'@opencode/ai/providers/openai-compatible',settings:{baseURL:String(ctx.options.baseURL),apiKey:'local-fixture'}},models:[{...Model.Info.default(provider,Model.ID.make('fixture')),name:'fixture'}]}));
 const cleanup=await setupServer(ctx);
 const service=()=>{const services=(globalThis as typeof globalThis&{[key:symbol]:unknown})[Symbol.for('ultracode.workflow-services.v1')] as Map<string,{service:ControlService}>;return [...services.values()][0]!.service;};
 await ctx.rpc.register({id:'ultracode.launch.fixture',methods:{partial:{input:{type:'object'},output:{type:'object'}},reconnect:{input:{type:'object'},output:{type:'object'}}},events:{}},{
  partial:async(input)=>service().propose({origin:(input as {origin:string}).origin,source:'return 1;',args:null,rules:[],models:{reader:'control-fixture/fixture'}},ctx),
  reconnect:async()=>{await service().reconnect();return {connected:true};},
 });
 await ctx.rpc.register({id:'ultracode.control.fixture',methods:{invoke:{input:{type:'object'},output:{type:'object'}}},events:{}},{invoke:async(input)=>{
  try{const args=input as {origin:string;request:any};const tool=(await ctx.tool.list()).find(t=>t.id==='ultracode_control');if(!tool)throw Error('CONTROL_TOOL_MISSING');const result=await tool.execute(args.request as never,{sessionID:args.origin,agent:'build',messageID:'msg_incomplete_fixture',id:'call_incomplete_fixture',signal:new AbortController().signal,progress:async()=>{}} as never);return {text:result.content};}catch(error){return {error:String(error)};}
 }});
 return cleanup;
}});
