// Contract checks adapted from hesreallyhim/ultracode-workflows (MIT).
// Static analysis only: workflow source is never evaluated by the host.
import {parse} from 'acorn';
import {basename} from 'node:path';
import {parseMeta,stripMeta} from './meta';
import {validateSource} from '../contracts/source';
export interface LintDiagnostic {severity:'error'|'warning';rule:string;message:string}
function walk(node:any,visit:(node:any)=>void){if(!node||typeof node.type!=='string')return;visit(node);for(const value of Object.values(node)){if(Array.isArray(value)){for(const child of value)walk(child,visit);}else if(value&&typeof value==='object')walk(value,visit);}}
/** A comment such as `// sequential: each unit edits the same migration` above or inside a loop marks it as ordered on purpose. */
const ORDERED=/(\/\/|\/\*)\s*sequential\b/i;
// Only loops over a collection (`for…of`, `for…in`, `for (…; i < items.length; …)`): those are the ones whose
// iterations are often independent. Retry and fix-until-green loops (`while`, `round <= 3`) are ordered by nature.
const collectionLoop=(n:any)=>n.type==='ForOfStatement'||n.type==='ForInStatement'||n.type==='ForStatement'&&n.test?.type==='BinaryExpression'&&n.test.right?.type==='MemberExpression'&&(n.test.right.property?.name==='length'||n.test.right.property?.value==='length');
/**
 * Loops over a collection that wait for agent() or workflow() one iteration at a time, including through local
 * helper functions that call them. Advisory only; ordered loops say so with a `// sequential: <reason>` comment.
 * Lines are 1-based in the full source, including the meta header.
 */
export function sequentialAgentLoops(source:string):number[]{
 let body:string,ast:any;try{body=stripMeta(source);ast=parse('(async function(){\n'+body+'\n})',{ecmaVersion:2022,locations:true});}catch{return [];}
 const offset=source.slice(0,source.length-body.length).split('\n').length-1,lines=body.split('\n');
 // Local helpers that start agents, resolved transitively: `const build = m => agent(...)`, `async function unit() {...}`.
 const helpers=new Set(['agent','workflow']),defs:[string,any][]=[];
 walk(ast,n=>{if(n.type==='FunctionDeclaration'&&n.id)defs.push([n.id.name,n.body]);if(n.type==='VariableDeclarator'&&n.id?.type==='Identifier'&&['ArrowFunctionExpression','FunctionExpression'].includes(n.init?.type))defs.push([n.id.name,n.init.body]);});
 const calls=(node:any)=>{let hit=false;walk(node,n=>{if(!hit&&n.type==='CallExpression'&&helpers.has(n.callee?.name))hit=true;});return hit;};
 for(let grew=true;grew;){grew=false;for(const [name,fn] of defs)if(!helpers.has(name)&&calls(fn)){helpers.add(name);grew=true;}}
 const waits=(node:any)=>{let hit=false;walk(node,n=>{if(hit||n.type!=='AwaitExpression')return;let inner=n.argument;while(inner?.type==='CallExpression'&&inner.callee?.type==='MemberExpression')inner=inner.callee.object;if(inner?.type==='CallExpression'&&helpers.has(inner.callee?.name))hit=true;});return hit;};
 const found:number[]=[];
 const visit=(node:any)=>{
  if(!node||typeof node.type!=='string')return;
  // A loop inside a parallel()/pipeline() lane is that lane's own ordered sequence; lanes still run concurrently.
  if(node.type==='CallExpression'&&['parallel','pipeline'].includes(node.callee?.name))return;
  if(collectionLoop(node)&&waits(node.body)){const line=node.loc.start.line-1,end=node.loc.end.line-1;if(!lines.slice(Math.max(0,line-4),end).some(l=>ORDERED.test(l)))found.push(offset+line);return;}
  for(const value of Object.values(node)){if(Array.isArray(value))for(const child of value)visit(child);else if(value&&typeof value==='object')visit(value);}
 };
 visit(ast);
 return found;
}
export function sequentialWarning(source:string):string{
 const loops=sequentialAgentLoops(source);if(!loops.length)return '';
 return 'Sequential agents: '+loops.length+' loop'+(loops.length>1?'s wait':' waits')+' for each agent before starting the next (line '+loops.slice(0,6).join(', ')+'), so those agents run one at a time. If the iterations are independent (separate files or questions), stop this run and relaunch it with parallel() or pipeline(). If they must be ordered, put a `// sequential: <reason>` comment above the loop.';
}
export function lintWorkflow(source:string,filename?:string,catalog:{name:string;source:string}[]=[]){
 const diagnostics:LintDiagnostic[]=[];const add=(severity:LintDiagnostic['severity'],rule:string,message:string)=>diagnostics.push({severity,rule,message});
 try{
  validateSource(source);const {meta}=parseMeta(source);if(filename&&basename(filename)!==meta.name+'.js')add('warning','meta-name','meta.name does not match filename');
  const declared=new Set((meta.phases??[]).map(p=>typeof p==='string'?p:p.title)),used=new Set<string>();
  const ast=parse('(async function(){\n'+stripMeta(source)+'\n})',{ecmaVersion:2022});
  const member=(n:any,o:string,p:string)=>n?.type==='MemberExpression'&&n.object?.name===o&&(n.computed?n.property?.value:n.property?.name)===p;
  walk(ast,n=>{
   if(n.type==='CallExpression'){
    if(member(n.callee,'Date','now')||member(n.callee,'Math','random'))add('error','determinism','Get time and variation from args');
    if(n.callee.name==='phase'&&typeof n.arguments[0]?.value==='string')used.add(n.arguments[0].value);
    if(n.callee.name==='workflow'){
     const child=catalog.find(w=>w.name===n.arguments[0]?.value);
     if(child){const body=parse('(async function(){\n'+stripMeta(child.source)+'\n})',{ecmaVersion:2022});walk(body,c=>{if(c.type==='CallExpression'&&c.callee.name==='workflow')add('error','composition','Child '+child.name+' also calls workflow()');});}
     else add('warning','composition','Child must exist at runtime');
    }
   }
   if(n.type==='NewExpression'&&n.callee.name==='Date'&&!n.arguments.some((a:any)=>a.type!=='SpreadElement'||a.argument.type==='ArrayExpression'&&a.argument.elements.length))add('error','determinism','new Date() may receive no arguments');
   if(n.type==='Property'&&(n.key.name??n.key.value)==='phase'&&typeof n.value?.value==='string')used.add(n.value.value);
  });
  const ordered=sequentialWarning(source);if(ordered)add('warning','sequential-agents',ordered);
  if(declared.size){for(const title of used)if(!declared.has(title))add('warning','phase-contract','Undeclared phase: '+title);for(const title of declared)if(!used.has(title))add('warning','phase-contract','Unused phase: '+title);}
 }catch(error){add('error','contract',String(error));}
 return {ok:!diagnostics.some(d=>d.severity==='error'),diagnostics};
}
