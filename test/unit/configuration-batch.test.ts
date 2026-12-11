import {test,expect} from 'bun:test';
import type {Context} from '@opencode/plugin/promise/plugin';
import {agentConfiguration} from '../../src/host/configuration';
test('only four model tiers accept configuration',async()=>{
 const context=(roles:unknown)=>({options:{roles}} as unknown as Context);
 const config=await agentConfiguration(context({reader:{model:'provider/cheap',deny:['edit'],defaultEffort:'low'}}));
 expect(Object.keys(config.roles)).toEqual(['reader','writer','reviewer','verifier']);
 expect(config.roles.reader.model).toBe('provider/cheap');
 expect(config.roles.reader.deny).toEqual(['edit']);
 expect(config.prompts).toEqual({});
 for(const roles of [{custom:{model:'provider/model'}},{reader:{base:'reader'}},{reader:{agent:'explore'}},{reader:{prompt:'custom'}},{reader:{promptAppend:'custom'}}])await expect(agentConfiguration(context(roles))).rejects.toThrow();
});
