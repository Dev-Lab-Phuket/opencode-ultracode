import {Model,Plugin,Provider} from '@opencode/plugin';
import type {Context} from '@opencode/plugin/promise/plugin';
import {PLUGIN_ID,setupServer} from '../../../src/server';

export default Plugin.define({id:PLUGIN_ID,async setup(ctx){
 const provider=Provider.ID.make('setup-failure-fixture');
 await ctx.provider.transform(editor=>editor.add({info:{...Provider.Info.empty(provider),name:'Service setup local fixture',activation:'enabled',package:'@opencode/ai/providers/openai-compatible',settings:{baseURL:String(ctx.options.baseURL),apiKey:'local-fixture'}},models:[{...Model.Info.default(provider,Model.ID.make('fixture')),name:'fixture'}]}));
 // Arm only the requested setup; the original location installs the real ownership boundary normally.
 let failOnce=false;
 const hook:Context['tool']['hook']=async(name,handler)=>{
  if(name==='execute.before'&&failOnce){failOnce=false;throw Error('FIXTURE_OWNERSHIP_BOUNDARY_INSTALL');}
  return ctx.tool.hook(name,handler);
 };
 const serverContext={...ctx,tool:{...ctx.tool,hook}};
 let cleanup:(()=>Promise<void>)|undefined;
 const schema={input:{type:'object'},output:{type:'object'}} as const;
 await ctx.rpc.register({id:'ultracode.setup-failure.fixture',methods:{open:schema,age:schema,launch:schema},events:{}},{
  open:async(input)=>{
   if(cleanup)throw Error('FIXTURE_ALREADY_OPEN');
   failOnce=(input as {fail?:boolean}).fail===true;
   try{cleanup=await setupServer(serverContext);return {opened:true};}catch(error){return {error:String(error)};}
  },
  age:async()=>{
   const globals=globalThis as typeof globalThis&{[key:symbol]:unknown};
   const openings=globals[Symbol.for('ultracode.project-owners.v1')] as Map<string,Promise<{version?:string}>>;
   let aged=0;for(const pending of openings.values()){(await pending).version='0.0.1';aged++;}
   return {aged};
  },
  launch:async(input)=>{
   const {origin}=input as {origin:string};
   const tool=(await ctx.tool.list()).find(item=>item.id==='ultracode_run');
   if(!tool)throw Error('FIXTURE_RUN_TOOL_MISSING');
   const result=await tool.execute({source:'return await agent("Return text",{label:"Recovered agent",agentType:"reader"});'} as never,{sessionID:origin,agent:'build',messageID:'msg_setup_failure_fixture',id:'call_setup_failure_fixture',signal:new AbortController().signal,progress:async()=>{}} as never);
   return {text:result.content};
  },
 });
 return async()=>{await cleanup?.();};
}});
