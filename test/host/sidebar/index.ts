import {Plugin,Provider,Model} from '@opencode/plugin';
import {setupServer,PLUGIN_ID} from '../../../src/server';
export default Plugin.define({id:PLUGIN_ID,async setup(ctx){
 const provider=Provider.ID.make('sidebar-fixture');await ctx.provider.transform(e=>e.add({info:{...Provider.Info.empty(provider),name:'Sidebar deterministic',activation:'enabled',package:'@opencode/ai/providers/openai-compatible',settings:{baseURL:String(ctx.options.baseURL),apiKey:'fixture-only'}},models:[{...Model.Info.default(provider,Model.ID.make('fixture')),name:'fixture'}]}));
 const close=await setupServer(ctx);const origin=await ctx.session.create({id:'ses_sidebar_fixture',agent:'build',model:{providerID:'sidebar-fixture',id:'fixture'},location:{directory:ctx.location.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]});
 const timer=setTimeout(async()=>{try{const tool=(await ctx.tool.list()).find(t=>t.id==='ultracode_run')!;await tool.execute({title:'Sidebar acceptance audit',source:'await agent("FAST fixture",{label:"Read project",agentType:"reader"}); return await agent("SLOW fixture: run shell sleep with description Checking fixtures",{label:"Verify fixtures",agentType:"writer"});'} as never,{sessionID:origin.id,agent:'build',messageID:'msg_sidebar_fixture',id:'call_sidebar_fixture',signal:new AbortController().signal,progress:async()=>{}} as never);}catch(error){console.error('SIDEBAR_FIXTURE',error);}},10000);
 return async()=>{clearTimeout(timer);await close();};
}});
