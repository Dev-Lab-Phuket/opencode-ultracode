import {test,expect} from 'bun:test';
import {verificationFailures,verificationReceipts,reconcileVerification} from '../../src/storage/verification';
test('verification receipts decode nested final JSON, ignore passing commands, retain every failing check and bound excerpts',()=>{
 const fail={command:'bun test',exitCode:1,output:'x'.repeat(5000)};
 const result=verificationFailures({output:JSON.stringify({checks:[fail,fail,{command:'build',exitCode:0,output:'pass'},{command:'lint',exitCode:2,outputExcerpt:'bad lint'}]})},'agent-0');
 expect(result).toEqual([{command:'bun test',exitCode:1,outputExcerpt:'x'.repeat(4096),source:'agent-0'},{command:'lint',exitCode:2,outputExcerpt:'bad lint',source:'agent-0'}]);expect(verificationFailures('failed: bun test, exit 1','workflow')).toEqual([]);
});
test('current checks use exact trimmed identity and durable source order, not historical failure count',()=>{
 const fail={command:' bun test ',exitCode:1},pass={command:'bun test',exitCode:0};
 const sources=[{source:'agent-1',readable:true,value:{checks:[fail]}},{source:'agent-2',readable:true,value:JSON.stringify({checks:[pass]})}];
 const history=verificationFailures(fail,'agent-1');
 expect(verificationReceipts(pass,'workflow')[0].exitCode).toBe(0);
 expect(reconcileVerification(sources,history)).toEqual({checks:[],unknown:[]});
 expect(reconcileVerification([...sources,{source:'workflow',readable:true,value:fail}],history).checks[0].exitCode).toBe(1);
 expect(reconcileVerification([sources[0],{source:'agent-2',readable:true,value:{command:'bun test other',exitCode:0}}],history).checks).toHaveLength(1);
 expect(reconcileVerification([{source:'agent-1',readable:false},sources[1]],history).unknown).toEqual(['agent-1']);
 expect(reconcileVerification(sources,[...history,{...history[0],source:'unmapped'}]).checks).toHaveLength(1);
 expect(reconcileVerification([{source:'agent-1',readable:true,value:{checks:[fail,{command:'bun  test',exitCode:0}]}}],history).checks).toHaveLength(1);
 const quoted={command:'printf "a  b"',exitCode:1};expect(reconcileVerification([{source:'agent-1',readable:true,value:quoted},{source:'agent-2',readable:true,value:{command:'printf "a b"',exitCode:0}}],verificationFailures(quoted,'agent-1')).checks).toHaveLength(1);
 expect(reconcileVerification([{source:'agent-1',readable:true,value:{checks:[fail,pass]}}],history).checks).toHaveLength(1);
});
