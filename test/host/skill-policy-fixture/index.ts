import {Plugin,Provider,Model,Skill} from '@opencode/plugin';
import {OpenCodeAdapter} from '../../../src/host/adapter';
import type {Prepared} from '../../../src/supervisor/controller';
import {catalogReady} from '../fixture-catalog';
export default Plugin.define({id:'skill.policy.proof',async setup(ctx){
 const awaitCatalog=catalogReady(ctx,'m0','fixture');
 const providerID=Provider.ID.make('m0');await ctx.provider.transform(e=>e.add({info:{...Provider.Info.empty(providerID),name:'local',activation:'enabled',package:'@opencode/ai/providers/openai-compatible',settings:{baseURL:String(ctx.options.baseURL),apiKey:'fixture'}},models:[{...Model.Info.default(providerID,Model.ID.make('fixture')),name:'fixture'}]}));
 await (await import('../../../src/host/role-agents')).registerRoleAgents(ctx);
 await ctx.skill.transform(e=>{for(const id of ['allowed','other','allowed-secret'])e.add({id:Skill.ID.make(id),name:Skill.Name.make(id),description:'Fixture '+id,path:import.meta.path as Skill.Info['path'],content:'LOADED:'+id});});
 const resources:unknown[]=[];await ctx.permission.hook('evaluate',event=>{if(event.action==='skill')resources.push([...event.resources]);});
 const adapters:OpenCodeAdapter[]=[];
 await ctx.rpc.register({id:'skill.proof',methods:{info:{input:{type:'object'},output:{type:'object'}},start:{input:{type:'object'},output:{type:'object'}}},events:{}},{info:async()=>({resources}),start:async raw=>{
 await awaitCatalog();const input=raw as {origin:string;p:Prepared;skills?:string[]};const parent=await ctx.session.get({sessionID:input.origin});
 const adapter=await OpenCodeAdapter.install(ctx,{origin:parent.id,workspace:parent.location.directory,models:{writer:'m0/fixture'},roles:{writer:{base:'writer',...(input.skills?{skills:input.skills}:{})}},runPolicy:[{action:'*',resource:'*',effect:'allow'}],ownsSession:id=>id===input.p.sessionId,assertCurrent:()=>{}});adapters.push(adapter);
 await adapter.create(input.p,new AbortController().signal);return {accepted:true};
 }});
 return async()=>{for(const adapter of adapters)await adapter.close();};
}});
