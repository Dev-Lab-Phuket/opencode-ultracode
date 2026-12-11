import type {Context} from '@opencode/plugin/promise/plugin';
/** A model the host can run, with the variant IDs it offers. */
export interface ModelCandidate {variants:string[]}
/**
 * Read the host's model list. Undefined means the model is not listed (yet); null means the list is unavailable
 * on this host. Reading never changes the catalog, unlike a transform probe: registering and disposing a probe makes
 * the host rebuild its catalog and every open tab refetch the model list.
 */
export async function listedModel(ctx:Context,providerID:string,modelID:string):Promise<ModelCandidate|undefined|null>{
 const list=(ctx.model as {list?:unknown}).list;if(typeof list!=='function')return null;
 let response:unknown;try{response=await (list as ()=>Promise<unknown>).call(ctx.model);}catch{return null;}
 const items=Array.isArray(response)?response:(response as {data?:unknown}|null)?.data;if(!Array.isArray(items))return null;
 const model=items.find(item=>item&&String((item as {providerID?:unknown}).providerID)===providerID&&String((item as {id?:unknown}).id)===modelID) as {variants?:{id:unknown}[]}|undefined;
 return model?{variants:(model.variants??[]).map(variant=>String(variant.id))}:undefined;
}
/** Catalog editor lookup; also sees models the list omits (for example ones disabled by another plugin). */
export async function probedModel(ctx:Context,providerID:string,modelID:string):Promise<ModelCandidate|undefined>{
 let found:ModelCandidate|undefined;
 const probe=await ctx.model.transform(editor=>{const candidate=editor.get(providerID as never,modelID as never);found=candidate?{variants:(candidate.variants??[]).map(variant=>String(variant.id))}:undefined;});
 await probe.dispose();return found;
}
/**
 * Repeated model lookup for one wait: reads the list every time and probes the catalog editor only when the list is
 * unavailable, or once on the first miss and once on the last attempt, so a model the list omits keeps working
 * without a probe (and a host-wide catalog refresh) every poll.
 */
export function modelLookup(ctx:Context,providerID:string,modelID:string){
 let probes=0;
 return async(final:boolean):Promise<ModelCandidate|undefined>=>{
  const result=await listedModel(ctx,providerID,modelID);if(result)return result;
  if(result===null||probes===0||final){probes++;return probedModel(ctx,providerID,modelID);}
  return undefined;
 };
}
