import {test,expect} from 'bun:test';
import {parseAgentOutput,JSON_INSTRUCTION} from '../../src/host/output';
const schema={type:'object',required:['ok'],properties:{ok:{type:'boolean'}},additionalProperties:false};
test('first unique JSON candidate accepts surrounding prose, rejects conflicting candidates and invalid schemas',()=>{for(const text of ['{"ok":true}','comment\n```json\n{"ok":true}\n```\n- Approved review','{"ok":true} prose {"ok":true}'])expect(parseAgentOutput(text,schema)).toEqual({ok:true});for(const text of ['{"ok":true} {"ok":false}','```json\n{}\n```\n```json\n{"ok":true}\n```','```json\n{"ok":"yes"}\n```','not JSON'])expect(()=>parseAgentOutput(text,schema)).toThrow();});
test('native system instruction requests raw JSON without fences',()=>{expect(JSON_INSTRUCTION).toContain('only raw JSON');expect(JSON_INSTRUCTION).toContain('Do not use Markdown fences');});
