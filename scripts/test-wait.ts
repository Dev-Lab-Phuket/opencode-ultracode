/** Poll observable state with a real deadline, preserving diagnostics on failure. */
export async function waitFor<T>(read:()=>Promise<T>,ready:(value:T)=>boolean,{timeoutMs=5000,intervalMs=10,label='condition'}={}){
 const deadline=performance.now()+timeoutMs;let value:T;
 do{value=await read();if(ready(value))return value;await Bun.sleep(Math.min(intervalMs,Math.max(0,deadline-performance.now())));}while(performance.now()<deadline);
 throw Error('Timed out waiting for '+label+': '+JSON.stringify(value));
}
