import type {Context} from '@opencode/plugin/promise/plugin';

/**
 * Hosts build the model catalog after plugin setup returns, so a fixture RPC that runs right after
 * startup can race it (observed on 2.2.7 and 2.3.0). Fixtures that create sessions directly, without the
 * production auto-resume wait, call this before their first operation. Never call it inside setup: the
 * catalog does not finish until setup returns.
 */
export function catalogReady(ctx:Context,providerID:string,modelID:string,timeoutMs=10_000):()=>Promise<void>{
 let ready:Promise<void>|undefined;
 return ()=>{
  ready??=(async()=>{
   for(const deadline=Date.now()+timeoutMs;;){
    let found=false;
    const probe=await ctx.model.transform(editor=>{found=!!editor.get(providerID as never,modelID as never);});
    await probe.dispose();
    if(found||Date.now()>=deadline)return;
    await Bun.sleep(25);
   }
  })();
  return ready;
 };
}
