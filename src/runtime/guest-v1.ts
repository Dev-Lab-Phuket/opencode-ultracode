// Evaluated only in the native guest; never host eval.
export const GUEST_V1 = String.raw`(function(native,input){
'use strict';
const parse=JSON.parse,stringify=JSON.stringify,freeze=Object.freeze,keys=Object.keys,ds=Object.getOwnPropertyDescriptors;
const own=Object.hasOwn,proto=Object.getPrototypeOf,symbols=Object.getOwnPropertySymbols,isArray=Array.isArray;
const op=Object.prototype,ap=Array.prototype,finite=Number.isFinite,P=Promise,E=Error,S=Set;
let id=0,phases=0,logs=0,closed=false,spent=0,currentPhase,workflowCalls=0;const phaseNames=new Map();
function seal(v){if(v&&typeof v==='object'){for(const k of keys(v))seal(v[k]);freeze(v);}return v;}
seal(input);
function encode(v,result=false){
 const seen=new S();let nodes=0;
 function visit(v,d){
  if(d>64)throw new E('JSON_DEPTH');if(++nodes>1048576)throw new E('JSON_SIZE');
  if(result&&v===undefined)return 'null';if(v===null||typeof v==='boolean')return stringify(v);
  if(typeof v==='number'){if(!finite(v))throw new E('NON_JSON');return stringify(v);}
  if(typeof v==='string'){if(v.length>1048576)throw new E('JSON_SIZE');return stringify(v);}
  if(typeof v!=='object'||seen.has(v))throw new E('NON_JSON');
  const p=proto(v);if(p!==op&&p!==ap&&p!==null)throw new E('EXOTIC_JSON');
  if(symbols(v).length)throw new E('NON_JSON');const descriptors=ds(v),ks=keys(descriptors);seen.add(v);
  for(const k of ks)if(!own(descriptors[k],'value')||k==='toJSON')throw new E('BEHAVIOR_JSON');
  const out=[];let text;
  if(isArray(v)){if(ks.length!==v.length+1)throw new E('SPARSE_ARRAY');for(let i=0;i<v.length;i++){if(!descriptors[i])throw new E('SPARSE_ARRAY');out.push(visit(descriptors[i].value,d+1));}text='['+out.join(',')+']';}
  else{for(const k of ks.sort()){if(result&&descriptors[k].value===undefined)continue;if(!descriptors[k].enumerable)throw new E('HIDDEN_JSON');out.push(visit(k,d+1)+':'+visit(descriptors[k].value,d+1));}text='{'+out.join(',')+'}';}
  seen.delete(v);if(text.length>1048576)throw new E('JSON_SIZE');return text;
 }
 return visit(v,0);
}
function fatal(e){closed=true;native('fatal',encode({message:String(e)}));}
const api={agent(spec){
 if(closed)return P.reject(new E('ADMISSION_CLOSED'));
 try{const encoded=encode({id:id+1,spec});id++;return native('call',encoded).then(text=>{const r=parse(text);if(r.reject)throw new E(r.value.message);const usage=r.value.usage;if(usage)spent+=(usage.inputTokens||0)+(usage.outputTokens||0);return seal(r.value);});}catch(e){return P.reject(e);}
},phase(name,details={}){if(typeof name!=='string'||!name||name.length>4096||++phases>input.limits.phases){fatal('PHASE_LIMIT');throw new E('PHASE_LIMIT');}const id='phase-'+phases;native('phase',encode({id,name,...details}));return id;
},log(message){if(typeof message!=='string'||++logs>input.limits.logs){fatal('LOG_LIMIT');throw new E('LOG_LIMIT');}native('log',encode({message}));
}};
const total=input.info.budget===null?undefined:input.info.budget;
const budget=freeze({total,spent:()=>spent,remaining:()=>total===undefined?Infinity:Math.max(0,total-spent)});
function checkBudget(){if(total!==undefined&&spent>=total)throw new E('BUDGET_EXHAUSTED');}
function phaseTitle(title,scope){const names=scope?scope.names:phaseNames;if(names.has(title))return names.get(title);const id=api.phase(title,scope?{parent:scope.id}:{});names.set(title,id);return id;}
async function agent(prompt,opts={},scope){
 checkBudget();if(typeof prompt!=='string'||!prompt||!opts||typeof opts!=='object'||isArray(opts))throw new E('AGENT_ARGUMENT');
 for(const k of keys(opts))if(!['label','phase','schema','effort','agentType','model','isolation','stallMs'].includes(k))throw new E('AGENT_OPTION:'+k);
 if(opts.isolation!==undefined&&opts.isolation!=='worktree')throw new E('ISOLATION_ARGUMENT');
 const role=opts.agentType===undefined?'writer':opts.agentType;
 const meaningful=prompt.trim().replace(/^(?:(?:read[- ]only[.!:]?\s*)|(?:you are\s+(?:(?:an?|the)\s+)?[^.!:\n]*[.!:\n]\s*))+/i,'').trim();
 const words=(meaningful||prompt).replace(/\s+/g,' ').trim().split(' ').slice(0,6).join(' ');
 const title=String(role)+': '+words;const fallback=title.length<=40?title:title.slice(0,40).replace(/\s+\S*$/,'').trim();
 const s={label:opts.label===undefined?fallback:opts.label,role,prompt};
 if(opts.effort!==undefined){if(!['low','medium','high','xhigh','max'].includes(opts.effort))throw new E('ARGUMENT_INVALID:effort');s.effort=opts.effort;}
 if(opts.model!==undefined)s.model=opts.model;if(opts.schema!==undefined)s.outputSchema=opts.schema;if(opts.isolation)s.isolation=opts.isolation;
 if(opts.stallMs!==undefined){if(!Number.isSafeInteger(opts.stallMs)||opts.stallMs<1||opts.stallMs>86400000)throw new E('ARGUMENT_INVALID:stallMs');s.stallMs=opts.stallMs;}
 const group=opts.phase===undefined?(scope?scope.currentPhase||scope.id:currentPhase):phaseTitle(opts.phase,scope);if(group)s.phase=group;
 const r=await api.agent(s);if(!r.ok&&['AGENT_STALLED','PROVIDER_LIMIT'].includes(r.error.code))throw new E(r.error.message);return r.ok?r.output:null;
}
function parallel(thunks){if(!isArray(thunks)||thunks.length>input.limits.inputs||thunks.some(t=>typeof t!=='function'))return P.reject(new E('PARALLEL_ARGUMENT'));return P.all(thunks.map(t=>P.resolve().then(t).catch(()=>null)));}
function pipeline(items,...stages){if(!isArray(items)||items.length>input.limits.inputs||!stages.length||stages.some(s=>typeof s!=='function'))return P.reject(new E('PIPELINE_ARGUMENT'));return parallel(items.map((item,index)=>async()=>{let value=item;for(const stage of stages)value=await stage(value,item,index);return value;}));}
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
// The saved-workflow catalog arrives in bounded pages before the script body starts, so the 1 MiB start
// frame never carries it and the body runs exactly as it would with an inline catalog.
// Page requests use their own id range (above 2^30): agent call ordinals, and therefore replay, are unchanged.
let pages=1073741823;const nested=new Map();
async function loadCatalog(){let offset=0;while(offset<input.info.catalogSize){const reply=parse(await native('catalog',encode({id:++pages,offset})));if(reply.reject)throw new E(reply.value.message);const items=reply.value.workflows;if(!isArray(items)||!items.length)throw new E('CATALOG_PAGE');for(const w of items)nested.set(w.name,w);offset+=items.length;}}
async function workflow(ref,values){const parent=currentPhase,callIndex=++workflowCalls;let source,name,declared=[];if(ref&&typeof ref==='object'&&typeof ref.scriptPath==='string'){name=ref.scriptPath;values=ref.args;const reply=parse(await native('script',encode({id:++id,path:ref.scriptPath})));if(reply.reject)throw new E(reply.value.message);source=reply.value.source;declared=reply.value.phases||[];}else {name=typeof ref==='string'?ref:ref&&ref.name;if(!nested.has(name))throw new E('WORKFLOW_NOT_FOUND: '+name);const child=nested.get(name);if(child.tooLarge)throw new E('WORKFLOW_FRAME_SIZE: saved workflow '+name+' is too large to send to the runtime');source=child.source;declared=child.phases||[];}encode(values===undefined?null:values);const node=api.phase(name,{kind:'workflow',callIndex,...(parent?{parent}:{})}),scope={id:node,names:new Map(),currentPhase:undefined};for(const title of declared)phaseTitle(title,scope);const leaf=()=>P.reject(new E('WORKFLOW_NESTING_LIMIT'));let state='failed';try{const result=await new AsyncFunction('args','workflow','agent','phase',source)(seal(values),leaf,(prompt,opts)=>agent(prompt,opts,scope),title=>(scope.currentPhase=phaseTitle(title,scope)));state='done';return result;}finally{native('phase',encode({id:node,state}));}}
function deterministic(){throw new E('DETERMINISM: Date.now(), Math.random() and argumentless Date are not allowed');}
const NativeDate=Date;function SafeDate(...values){if(!new.target||!values.length)return deterministic();return new NativeDate(...values);}SafeDate.prototype=NativeDate.prototype;SafeDate.now=deterministic;SafeDate.parse=NativeDate.parse;SafeDate.UTC=NativeDate.UTC;Object.defineProperty(NativeDate.prototype,'constructor',{value:SafeDate});freeze(NativeDate.prototype);freeze(SafeDate);
for(const key of ['performance','crypto','fetch','XMLHttpRequest','WebSocket','setTimeout','setInterval','SharedArrayBuffer','Atomics','Worker','process','Bun','require','std','os','Proxy','WeakRef','FinalizationRegistry'])delete globalThis[key];
Object.defineProperty(globalThis,'Date',{value:SafeDate,configurable:false,writable:false});Math.random=deterministic;
for(const ctor of [Object,Array,Function,Promise,Set,Map,Number,String,Boolean,Error,TypeError,RangeError,Symbol,RegExp]){freeze(ctor.prototype);freeze(ctor);}
freeze(JSON);freeze(Math);freeze(Reflect);
for(const [key,value] of Object.entries({workflow:freeze(workflow),agent,parallel,pipeline,phase:title=>(currentPhase=phaseTitle(title)),log:api.log,budget,args:input.info.argsPresent===false?undefined:input.args}))Object.defineProperty(globalThis,key,{value,configurable:false,writable:false});
for(const title of input.info.phases||[])phaseTitle(title);
return function(body){P.resolve().then(loadCatalog).then(()=>body(globalThis.args)).then(value=>{closed=true;native('result',encode({ok:true,value},true));},error=>{closed=true;native('result',encode({ok:false,value:{message:String(error)}}));}).catch(fatal);};
})`;
