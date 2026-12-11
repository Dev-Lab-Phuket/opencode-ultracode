import {parseJSON,canonical,type JSONValue} from '../contracts/json';
import {assertSchema} from '../contracts/schema';
export const JSON_INSTRUCTION='Return only raw JSON matching the requested output schema. Return only the JSON object, no prose before or after. Do not use Markdown fences, commentary or reasoning in the final response.';
export function parseAgentOutput(text:string,schema?:unknown){
 try{const value=parseJSON(text);if(schema!==undefined)assertSchema(schema,value);return value;}catch(error){if(!/[{\[]|```/.test(text))throw error;}
 const candidates:JSONValue[]=[];let firstError:unknown;
 const consider=(source:string)=>{try{candidates.push(parseJSON(source));}catch(error){firstError??=error;}};
 let cursor=0;while(cursor<text.length){const start=text.slice(cursor).search(/[{\[]/);if(start<0)break;const offset=cursor+start,stack:string[]=[];let quoted=false,escaped=false,end=-1;
  for(let i=offset;i<text.length;i++){const c=text[i];if(quoted){if(escaped)escaped=false;else if(c==='\\')escaped=true;else if(c==='"')quoted=false;continue;}if(c==='"'){quoted=true;continue;}if(c==='{'||c==='[')stack.push(c);else if(c==='}'||c===']'){const opening=stack.pop();if((opening==='{'&&c!=='}')||(opening==='['&&c!==']'))break;if(!stack.length){end=i+1;break;}}}
  if(end<0){cursor=offset+1;continue;}consider(text.slice(offset,end));cursor=end;
 }
 if(!candidates.length)throw firstError??Error('No JSON object or array found in final response.');const unique=new Map(candidates.map(value=>[canonical(value),value]));if(unique.size!==1)throw Error('Ambiguous final response: multiple different JSON candidates.');const output=[...unique.values()][0];if(schema!==undefined)assertSchema(schema,output);return output;
}
