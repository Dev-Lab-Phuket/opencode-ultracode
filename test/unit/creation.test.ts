import {expect,test} from 'bun:test';
import {modelAvailabilityTimeout} from '../../src/runtime/creation';
test('model availability timeout is bounded with a thirty-second default',()=>{
 expect(modelAvailabilityTimeout(undefined)).toBe(30000);expect(modelAvailabilityTimeout(0)).toBe(0);expect(modelAvailabilityTimeout(300000)).toBe(300000);
 for(const value of [-1,300001,1.5,'30000'])expect(()=>modelAvailabilityTimeout(value)).toThrow('MODEL_AVAILABILITY_TIMEOUT_RANGE');
});
