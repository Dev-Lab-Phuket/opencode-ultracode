/** Read only public error envelopes, never assistant text/reasoning or tool inputs. */
export function nativeFailureReason(session:unknown,messages:unknown[]){
 const safe=(value:unknown,depth=0):string=>{if(depth>8||!value)return '';if(typeof value==='string')return value.slice(0,4096);if(typeof value!=='object')return '';const r=value as Record<string,unknown>;return ['type','code','message','reason','error','cause','data','detail'].map(k=>safe(r[k],depth+1)).filter(Boolean).join(': ').slice(0,4096);};
 const record=(value:unknown)=>value&&typeof value==='object'?value as Record<string,unknown>:{};
 const s=record(session);const direct=safe(s.error??s.failure??record(s.status).error);if(direct)return direct;
 for(const raw of [...messages].reverse()){const m=record(raw),info=record(m.info),properties=record(m.properties);const reason=safe(m.error??m.failure??info.error??properties.error??(m.type==='error'?m:undefined));if(reason)return reason;}
 return 'Native execution failed without a reported terminal reason.';
}
