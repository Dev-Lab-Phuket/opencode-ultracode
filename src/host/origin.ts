import type {Context} from '@opencode/plugin/promise/plugin';
import {readActiveTranscript} from './transcript';
type Session=Awaited<ReturnType<Context['session']['get']>>;
/** Session creation need not persist the agent used by the host's prompt loop. */
export async function resolveOriginAgent(ctx:Context,session:Session,required=false){
 let id=session.agent;
 if(!id&&typeof ctx.session.context==='function'){const messages=await readActiveTranscript(ctx,session.id);for(let i=messages.length-1;i>=0;i--){const message=messages[i];if(message.type==='assistant'&&message.agent){id=message.agent;break;}}}
 if(!id&&ctx.agent.list){const available=await ctx.agent.list();id=available.data.find(a=>!a.hidden&&a.mode!=='subagent')?.id;}
 const agent=id?(await ctx.agent.get({agentID:id})).data:undefined;
 if(!agent&&required)throw Error('ORIGIN_AGENT_REQUIRED: inheritOriginPermissions requires an originating agent; no session agent, assistant-message agent, or host primary agent resolved');
 return agent;
}
export function originDirectory(ctx:Context,session:Session){const directory=session.location?.directory??ctx.location?.directory;if(!directory)throw Error('ORIGIN_WORKSPACE_REQUIRED: neither the session nor host recorded a workspace directory');return directory;}
