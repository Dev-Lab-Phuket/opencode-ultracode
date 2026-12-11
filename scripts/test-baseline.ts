import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
const root=process.env.ULTRACODE_TIMING_DIR??join(process.cwd(),'.test-timings-baseline');
await mkdir(root,{recursive:true});
const results=[];
for(const stage of ['typecheck','typecheck:tui','lint','test:unit','test:security','test:integration','test:host','build','test:release']){
 const start=performance.now();const args=stage.startsWith('test:')?['test',stage==='test:release'?'test/e2e':'test/'+stage.slice(5),...(stage==='test:release'?['test/integration/install-retention.test.ts']:[]),'--timings='+root+'/'+stage.replace(':','-')+'.json','--update-timings']:['run',stage];
 const child=Bun.spawn(['bun',...args],{env:{...process.env,ULTRACODE_TEST_PROFILE:'1'},stdout:'pipe',stderr:'pipe'});
 const [out,err,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
 await Bun.write(root+'/'+stage.replace(':','-')+'.log',out+'\n'+err);results.push({stage,seconds:(performance.now()-start)/1000,code});await Bun.write(root+'/stages.json',JSON.stringify(results,null,2));console.log(results.at(-1));
 if(code)process.exit(code);
}
export {};
