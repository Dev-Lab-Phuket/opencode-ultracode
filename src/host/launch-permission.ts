import type {Context} from '@opencode/plugin/promise/plugin';
import {match} from './policy';
export async function assertLaunch(ctx:Context,tool:{sessionID:string;agent:string;messageID:string;id:string},name:string){
 const session=await ctx.session.get({sessionID:tool.sessionID}),agent=(await ctx.agent.get({agentID:tool.agent})).data;
 const rules=[...agent.permissions,...(session.permissions??[])];
 // A catch-all alone does not opt into launch approval; explicit launch/tool rules do.
 for(const action of ['ultracode.launch',name])if(rules.some(r=>r.action!=='*'&&match(action,r.action)))await ctx.permission.assert({sessionID:tool.sessionID,agent:tool.agent,action,resources:[name],source:{type:'tool',messageID:tool.messageID,id:tool.id}});
}
