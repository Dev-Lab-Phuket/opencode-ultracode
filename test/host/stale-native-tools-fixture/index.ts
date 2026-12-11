import {Plugin,Model,Provider} from '@opencode/plugin';
import {setupServer,PLUGIN_ID} from '../../../src/server';
// Test-only projection fault: no DB writes or real unfinished effects. Native lifecycle stays real.
export default Plugin.define({id:PLUGIN_ID,async setup(ctx){
 const provider=Provider.ID.make('control-fixture');
 await ctx.provider.transform(editor=>editor.add({info:{...Provider.Info.empty(provider),name:'Stale tool loopback fixture',activation:'enabled',package:'@opencode/ai/providers/openai-compatible',settings:{baseURL:String(ctx.options.baseURL),apiKey:'fixture'}},models:[{...Model.Info.default(provider,Model.ID.make('fixture')),name:'fixture'}]}));
 let injected=0,interrupts=0,projection='stale';const targets=new Map<string,string>();
 const session={...ctx.session,get:async(input:Parameters<typeof ctx.session.get>[0])=>{const child=await ctx.session.get(input);if(!child.metadata?.ultracode||!child.outcome)return child;if(projection==='complete-missing')return {...child,time:{...child.time,idle:undefined}};if(projection==='complete-mismatch'||projection==='unresolved-mismatch'||projection==='contradictory')return {...child,time:{...child.time,idle:child.time.created}};return child;},context:async(input:Parameters<typeof ctx.session.context>[0])=>{
  const messages=await ctx.session.context(input);const child=await ctx.session.get({sessionID:input.sessionID});
  if(!child.metadata?.ultracode||messages.some(m=>m.type==='user'&&JSON.stringify(m).includes('STALE_NATIVE_COMPLETED_SIBLING')))return messages;
  let target=targets.get(input.sessionID);
  if(!target){const idle=messages.findIndex(m=>m.type==='idle');const assistant=messages.slice(0,idle).find(m=>m.type==='assistant');if(assistant&&idle>0){target=assistant.id;targets.set(input.sessionID,target);}}
  return messages.map(m=>{if(projection==='contradictory'&&m.type==='idle'){injected++;return {...m,outcome:m.outcome==='succeeded'?'interrupted' as const:'succeeded' as const};}if(m.id!==target||m.type!=='assistant')return m;if(projection.startsWith('complete-')){injected++;return m;}injected++;return {...m,time:{created:m.time.created},content:[{type:'tool' as const,id:'fixture-stranded',name:'execute',state:{status:'running' as const,input:{},metadata:{}},time:{created:m.time.created}}]};});
 },interrupt:async(input:Parameters<typeof ctx.session.interrupt>[0])=>{interrupts++;return ctx.session.interrupt(input);}};
 const cleanup=await setupServer({...ctx,session});
 await ctx.rpc.register({id:'ultracode.stale.fixture',methods:{evidence:{input:{type:'object'},output:{type:'object'}},invoke:{input:{type:'object'},output:{type:'object'}}},events:{}},{
  evidence:async()=>({injected,interrupts,targets:[...targets.keys()],nativeSessions:await Promise.all([...targets].map(async([sessionID,target])=>{const child=await ctx.session.get({sessionID});const messages=await ctx.session.context({sessionID});const assistant=messages.filter(m=>m.type==='assistant').find(m=>m.id===target);return {sessionID,outcome:child.outcome,idle:child.time.idle,target,assistantCompleted:assistant?.time.completed,idleOutcomes:messages.filter(m=>m.type==='idle').map(m=>m.outcome),unfinishedTools:messages.flatMap(m=>m.type==='assistant'?m.content.filter(p=>p.type==='tool'&&['pending','running'].includes(p.state.status)):[]).length};}))}),
  invoke:async(input)=>{try{const args=input as {origin:string;request:any;tool?:string;projection?:string};if(args.projection)projection=args.projection;const tool=(await ctx.tool.list()).find(t=>t.id===(args.tool??'ultracode_control'));if(!tool)throw Error('CONTROL_TOOL_MISSING');const result=await tool.execute(args.request as never,{sessionID:args.origin,agent:'build',messageID:'msg_stale_fixture',id:'call_stale_fixture',signal:new AbortController().signal,progress:async()=>{}} as never);return {text:result.content};}catch(error){return {error:String(error)};}},
 });
 return cleanup;
}});
