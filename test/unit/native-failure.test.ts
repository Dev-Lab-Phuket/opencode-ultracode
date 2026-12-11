import {test,expect} from 'bun:test';
import {nativeFailureReason} from '../../src/host/native-failure';
test('native failures expose bounded terminal errors without reasoning',()=>{expect(nativeFailureReason({},[{type:'assistant',reasoning:'SECRET',text:'SECRET'},{type:'idle',error:{type:'provider.no-route',message:'Model unavailable',reasoning:'SECRET'}}])).toBe('provider.no-route: Model unavailable');expect(nativeFailureReason({error:{message:'x'.repeat(9000)}},[]).length).toBe(4096);expect(nativeFailureReason({},[{type:'assistant',reasoning:'SECRET'}])).not.toContain('SECRET');});
