import {test,expect} from 'bun:test';
import {nativeUsage,terminalConsistent} from '../../src/agents/usage';
test('native usage preserves unknown and partial values, including genuine zero',()=>{
 expect(nativeUsage([])).toBeNull();expect(nativeUsage([{}])).toBeNull();
 expect(nativeUsage([{tokens:{input:4,output:2}},{tokens:{input:3}}])).toEqual({inputTokens:7});
 expect(nativeUsage([{tokens:{input:0,output:0},cost:0}])).toEqual({inputTokens:0,outputTokens:0,cost:0});
 expect(nativeUsage([{tokens:{input:NaN,output:2},cost:-1}])).toEqual({outputTokens:2});
});
test('contradictory/stale native terminal evidence refuses success',()=>{
 expect(()=>terminalConsistent('succeeded','interrupted',false,0)).toThrow('CONTRADICTORY_TERMINAL');
 expect(terminalConsistent('succeeded',undefined,false,0)).toBe(false);
 expect(terminalConsistent('succeeded','succeeded',true,0)).toBe(false);
 expect(terminalConsistent('succeeded','succeeded',false,1)).toBe(false);
 expect(terminalConsistent('succeeded','succeeded',false,0)).toBe(true);
});
