/** Time and tool-call signal shown to workflow agents so they can pace their work. */
export interface ResourceState {elapsedMs:number;stallMs:number;toolCalls:number;maxToolCalls:number}
// The text sits in the system prompt, and every change invalidates the provider's prompt cache for the rest of the
// request. Values are therefore coarse: elapsed time in 10-minute steps for the first hour and 30-minute steps after,
// and tool calls only once an agent passes half of its limit, in 10% steps.
export function resourceSignalText(s:ResourceState):string{
 const elapsed=Math.max(0,s.elapsedMs),step=elapsed<3600000?600000:1800000,minutes=Math.floor(elapsed/step)*step/60000;
 const parts=['Resources:',minutes<10?'you started less than 10 minutes ago.':'you have been working for about '+minutes+' minutes.'];
 parts.push('No deadline applies, so take the time the task needs and check your result before you finish. You are restarted only after '+Math.max(1,Math.round(s.stallMs/60000))+' minutes with no output and no running tool.');
 if(s.maxToolCalls>0&&s.toolCalls>=s.maxToolCalls/2){const used=Math.min(100,Math.floor(s.toolCalls/s.maxToolCalls*10)*10);parts.push('You have used about '+used+'% of your '+s.maxToolCalls+' tool calls; at the limit you are interrupted.');}
 return parts.join(' ');
}
export function resourceSignalsOption(value:unknown):boolean{if(value!==undefined&&typeof value!=='boolean')throw Error('RESOURCE_SIGNALS_BOOLEAN');return value!==false;}
