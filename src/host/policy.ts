/** Native user layers retain OpenCode's wildcard semantics; run layers opt into path globs. */
export type Rule = { action: string; resource: string; effect: "allow" | "ask" | "deny" };
export const DEFAULT_ACTION = "$default";
export function runPolicyLayer(rules:readonly Rule[]):Rule[]{
 if(rules.some(r=>r.action===DEFAULT_ACTION))return [...rules];
 const narrow=rules.length>0&&rules.every(r=>r.effect==='allow'&&r.action!=='*'&&r.action!==DEFAULT_ACTION);
 return [...(narrow?[{action:DEFAULT_ACTION,resource:'*',effect:'deny' as const}]:[{action:DEFAULT_ACTION,resource:'*',effect:'allow' as const}]),...rules];
}
export function match(input:string,pattern:string,pathSegments=false):boolean{
 let escaped='';const normalized=pattern.replaceAll('\\','/');
 for(let i=0;i<normalized.length;i++){const c=normalized[i];if(c==='*'){if(normalized[i+1]==='*'){escaped+='.*';i++;}else escaped+=pathSegments?'[^/]*':'.*';}else if(c==='?')escaped+=pathSegments?'[^/]':'.';else escaped+=('\\.^$+{}()|[]'.includes(c)?'\\':'')+c;}
 if(escaped.endsWith(' .*'))escaped=escaped.slice(0,-3)+'( .*)?';
 return new RegExp('^'+escaped+'$',process.platform==='win32'?'si':'s').test(input.replaceAll('\\','/'));
}
export function intersect(effect:Rule['effect'],action:string,resources:readonly string[],policies:readonly (readonly Rule[])[]):Rule['effect']{
 const effects=[effect,...policies.flatMap(rules=>{const fallback=rules.find(r=>r.action===DEFAULT_ACTION);return resources.map(resource=>[...rules].reverse().find(r=>r.action!==DEFAULT_ACTION&&match(action,r.action)&&match(resource,r.resource,!!fallback&&!(r.action==='*'&&r.resource==='*')))?.effect??fallback?.effect??'allow');})];
 return effects.includes('deny')?'deny':effects.includes('ask')?'ask':'allow';
}
