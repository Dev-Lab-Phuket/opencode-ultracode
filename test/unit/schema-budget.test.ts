import {expect,test} from 'bun:test';
import {assertSchema} from '../../src/contracts/schema';
test('repeated large Unicode constraints scan once without repeated materialization',async()=>{
 const value='😀'.repeat(250000),schema={allOf:Array.from({length:900},()=>({minLength:250000,maxLength:250000}))};
 let tick=false;setTimeout(()=>{tick=true;},0);const start=performance.now();
 expect(()=>assertSchema(schema,value)).not.toThrow();
 const elapsed=performance.now()-start;await Bun.sleep(0);expect(tick).toBe(true);expect(elapsed).toBeLessThan(500);
});
test('shared work allowance rejects repeated comparisons/traversals before unbounded work',()=>{
 const value='x'.repeat(500000);const start=performance.now();
 expect(()=>assertSchema({allOf:Array.from({length:50},()=>({not:{const:'different'}}))},value)).toThrow('SCHEMA_VALIDATION_LIMIT');
 expect(performance.now()-start).toBeLessThan(500);
 const items=Array.from({length:100000},()=>0);
 expect(()=>assertSchema({allOf:Array.from({length:100},()=>({items:true}))},items)).toThrow('SCHEMA_VALIDATION_LIMIT');
});
