import {Plugin,Provider,Model} from '@opencode/plugin';
import {OpenCodeAdapter} from '../../../src/host/adapter';
import {Store} from '../../../src/storage/store';
import {installOwnershipBoundary} from '../../../src/host/ownership';
import {join} from 'node:path';
import type {Prepared} from '../../../src/supervisor/controller';
import {catalogReady} from '../fixture-catalog';
export default Plugin.define({id:'permission.recovery.proof',async setup(ctx){
 const awaitCatalog=catalogReady(ctx,'m0','fixture');
 const providerID=Provider.ID.make('m0');await ctx.provider.transform(e=>e.add({info:{...Provider.Info.empty(providerID),name:'local',activation:'enabled',package:'@opencode/ai/providers/openai-compatible',settings:{baseURL:String(ctx.options.baseURL),apiKey:'fixture'}},models:[{...Model.Info.default(providerID,Model.ID.make('fixture')),name:'fixture'}]}));
 await (await import('../../../src/host/role-agents')).registerRoleAgents(ctx);
 const store=await Store.open(String(ctx.location.directory),join(String(ctx.location.directory),'..','recovery-authority'));store.acquire();await installOwnershipBoundary(ctx,store);
 const adapters:OpenCodeAdapter[]=[];
 await ctx.rpc.register({id:'permission.recovery',methods:{start:{input:{type:'object'},output:{type:'object'}}},events:{}},{start:async raw=>{
 await awaitCatalog();const input=raw as {origin:string;p:Prepared};const parent=await ctx.session.get({sessionID:input.origin});
 const adapter=await OpenCodeAdapter.install(ctx,{inheritOriginPermissions:true,origin:parent.id,workspace:parent.location.directory,models:{writer:'m0/fixture'},runPolicy:[{action:'*',resource:'*',effect:'allow'}],ownsSession:id=>id===input.p.sessionId,assertCurrent:()=>{}});adapters.push(adapter);
 store.transaction(()=>store.db.query('INSERT INTO host_calls VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(input.p.attemptId,1,'hash','{}',input.p.attemptId,input.p.sessionId,input.p.inputId,'dispatching',null,null,null,store.assertOwner().epoch));
 await adapter.create(input.p,new AbortController().signal);return {accepted:true};
 }});
 return async()=>{for(const a of adapters)await a.close();store.close();};
}});
