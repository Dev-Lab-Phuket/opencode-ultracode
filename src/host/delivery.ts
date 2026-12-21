import type {Context} from '@opencode/plugin/promise/plugin';
import type {Delivery} from '../supervisor/controller';
import type {Store} from '../storage/store';
import {deliveryText} from '../storage/digests';
import {readActiveTranscript} from './transcript';
/** One durable consolidated completion resumes the originating lead; it is not a new task. */
export function nativeDelivery(ctx:Context,origin:string,store?:Store):Delivery{
 const nativeID=(id:string)=>'msg_uc_delivery_'+id;
 async function inspect(id:string):Promise<'accepted'|'absent'|'unknown'>{try{
  const key=nativeID(id);const history=await readActiveTranscript(ctx,origin);
  const found=history.filter(m=>m.id===key);
  if(found.length)return found.length===1&&found[0].type==='synthetic'&&found[0].metadata?.ultracodeDelivery===id?'accepted':'unknown';
  // Public session domain does not expose inbox: retain uncertainty until a canonical retry response.
  return 'unknown';
 }catch{return 'unknown';}}
 return {inspect,async send(id:string,value:unknown){
  const text=store?deliveryText(store,id):undefined;if(text===undefined)throw Error('DELIVERY_TEXT_REQUIRED');const result=await ctx.session.synthetic({sessionID:origin,id:nativeID(id),text,resume:true,metadata:{ultracodeDelivery:id,ultracodeCompletion:true}});
  if(result.id!==nativeID(id)||result.payload.text!==text||result.payload.metadata?.ultracodeDelivery!==id)throw Error('DELIVERY_CANONICAL_CONFLICT');
 }};
}
