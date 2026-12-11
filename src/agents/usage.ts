import type {Usage} from '../contracts/v1';
export function nativeUsage(messages:readonly {tokens?:{input?:number;output?:number};cost?:number}[]):Usage{
 if(!messages.length)return null;
 const usage:Exclude<Usage,null>={};
 for(const [key,native] of [['inputTokens','input'],['outputTokens','output']] as const){if(messages.every(m=>typeof m.tokens?.[native]==='number'&&Number.isFinite(m.tokens[native])&&m.tokens[native]!>=0))usage[key]=messages.reduce((sum,m)=>sum+m.tokens![native]!,0);}
 if(messages.every(m=>typeof m.cost==='number'&&Number.isFinite(m.cost)&&m.cost>=0))usage.cost=messages.reduce((sum,m)=>sum+m.cost!,0);
 return Object.keys(usage).length?usage:null;
}
export function terminalConsistent(outcome:string|undefined,idleOutcome:string|undefined,unfinished:boolean,pending:number){
 if(outcome&&idleOutcome&&outcome!==idleOutcome)throw Error('CONTRADICTORY_TERMINAL');
 return !!outcome&&!!idleOutcome&&!unfinished&&pending===0;
}
