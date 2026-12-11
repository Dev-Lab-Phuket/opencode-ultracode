import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
const root=process.env.ULTRACODE_TIMING_DIR??join(process.cwd(),'.test-timings');
await mkdir(root,{recursive:true});
const results=[];
for(const stage of ['build','check']){
 const start=performance.now();const child=Bun.spawn(['bun','run',stage],{env:{...process.env,ULTRACODE_TEST_PROFILE:'1',ULTRACODE_TEST_TIMING_DIR:root},stdout:'pipe',stderr:'pipe'});
 const [out,err,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
 await Bun.write(join(root,stage+'.log'),out+'\n'+err);results.push({stage,seconds:(performance.now()-start)/1000,code});await Bun.write(join(root,'stages.json'),JSON.stringify(results,null,2));console.log(results.at(-1));if(code)process.exit(code);
}
export {};
