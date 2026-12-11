/** Settled public provider errors only; native retry turns remain host-owned. */
export interface ProviderLimit {provider:string;model:string;status?:number;message:string;resetAt:number}
const record=(v:unknown):Record<string,unknown>=>v&&typeof v==='object'?v as Record<string,unknown>:{};
export function resetTime(value:unknown,now:number,relative=false):number|undefined {
 if(typeof value==='string'&&!/^\d+(?:\.\d+)?$/.test(value.trim())){const n=Date.parse(value);return Number.isFinite(n)?n:undefined;}
 const n=typeof value==='number'?value:typeof value==='string'?Number(value):NaN;
 if(!Number.isFinite(n)||n<0)return undefined;
 return relative&&n<1e9?now+n*1000:n<1e12?n*1000:n;
}
function bodyReset(value:unknown,now:number,depth=0):number|undefined {
 if(depth>8)return;const r=record(value);
 for(const key of ['resets_at','reset_at','reset','resetsAt','retry_after'])if(r[key]!==undefined){const at=resetTime(r[key],now,key==='retry_after');if(at!==undefined)return at;}
 for(const nested of Object.values(r))if(nested&&typeof nested==='object'){const at=bodyReset(nested,now,depth+1);if(at!==undefined)return at;}
}
export function classifyLimit(error:unknown,provider:string,model:string,waitCount=0,now=Date.now()):ProviderLimit|undefined {
 const e=record(error);if(e.type!=='provider.rate-limit'&&e.type!=='provider.quota'&&!(e.type==='provider.internal'&&[502,503,529].includes(Number(e.status))))return;
 const message=typeof e.message==='string'?e.message:String(e.type);let resetAt:number|undefined;
 if(typeof e.retryAfterMs==='number'&&Number.isFinite(e.retryAfterMs)&&e.retryAfterMs>=0)resetAt=now+e.retryAfterMs;
 if(resetAt===undefined){try{const body=record(e.response).body;resetAt=bodyReset(typeof body==='string'?JSON.parse(body):body,now);}catch{/* malformed provider body uses message/backoff */}}
 if(resetAt===undefined){const iso=message.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/);if(iso)resetAt=resetTime(iso[0],now);}
 return {provider,model,...(typeof e.status==='number'?{status:e.status}:{}),message,resetAt:resetAt??now+(waitCount===0?60000:300000)};
}
export function settledProviderError(session:unknown,messages:unknown[]):unknown {
 const s=record(session);if(s.error)return s.error;
 for(const raw of [...messages].reverse()){const m=record(raw);if((m.type==='idle'||m.type==='assistant')&&m.error)return m.error;}
}
export function validateLimitOptions(waits:unknown=2,horizon:unknown=86400000){
 if(typeof waits!=='number'||!Number.isSafeInteger(waits)||waits<0||waits>10)throw Error('ARGUMENT_INVALID:limitWaits');
 if(typeof horizon!=='number'||!Number.isSafeInteger(horizon)||horizon<1)throw Error('ARGUMENT_INVALID:limitHorizonMs');
 return {limitWaits:waits,limitHorizonMs:horizon};
}
