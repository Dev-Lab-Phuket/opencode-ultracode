import {execute,workers} from './test-suite';
/** Fallback sharding for Bun versions without native file-parallel workers. */
export async function shards(files:string[],env:Record<string,string|undefined>){
 const groups=Array.from({length:Math.min(workers(),files.length)},()=>[] as string[]);
 files.forEach((file,index)=>{groups[index%groups.length]!.push(file);});
 const codes=await Promise.all(groups.map(group=>execute(['test',...group],env)));return codes.find(code=>code!==0)??0;
}
