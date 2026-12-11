import {join} from 'node:path';
const root=process.argv[2];if(!root)throw Error('Usage: bun scripts/test-report.ts <timing-directory>');
console.log(await Bun.file(join(root,'stages.json')).text());
for(const stage of ['integration','host']){
 const file=Bun.file(join(root,'test-'+stage+'.json'));if(!await file.exists())continue;
 const timings=await file.json();
 const entries=Object.entries(timings.files??timings).filter(([,value])=>typeof value==='number').sort((a,b)=>Number(b[1])-Number(a[1]));console.log('Slowest 20 '+stage,entries.slice(0,20));
 const stageLog=Bun.file(join(root,'test-'+stage+'.log'));const separate=await stageLog.exists();const full=await (separate?stageLog:Bun.file(join(root,'check.log'))).text();const lines=full.split('\n');let current='';const log=separate?full:lines.filter(line=>{if(line.startsWith('test/'))current=line;return line.startsWith('HOST_TIMING ')&&current.startsWith('test/'+stage+'/');}).join('\n');const totals={startup:0,shutdown:0,count:0};
 for(const match of log.matchAll(/HOST_TIMING (\{[^\n]+\})/g)){const row=JSON.parse(match[1]!);if(row.phase==='startup'){totals.startup+=row.ms;totals.count++;}else totals.shutdown+=row.ms;}
 console.log('Host lifecycle '+stage,totals,separate?'exact stage log':'approximate stage attribution from interleaved worker output');
}
