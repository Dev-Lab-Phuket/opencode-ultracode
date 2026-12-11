import {parse} from 'acorn';
export interface WorkflowMeta {name:string;description:string;whenToUse?:string;phases?:(string|{title:string;detail?:string})[]}
export function workflowName(name:string){if(!/^[a-z0-9-]{1,64}$/.test(name))throw Error('WORKFLOW_NAME: use lowercase letters, digits and hyphens');return name;}
function literal(node:any):unknown{
 if(node?.type==='Literal'&&(node.value===null||['string','number','boolean'].includes(typeof node.value))&&!node.regex)return node.value;
 if(node?.type==='ArrayExpression'&&node.elements.every(Boolean))return node.elements.map(literal);
 if(node?.type==='ObjectExpression'){const out:Record<string,unknown>=Object.create(null);for(const p of node.properties){if(p.type!=='Property'||p.kind!=='init'||p.method||p.computed||p.shorthand)throw Error('WORKFLOW_META_LITERAL');const key=p.key.type==='Identifier'?p.key.name:p.key.value;if(typeof key!=='string'||Object.hasOwn(out,key))throw Error('WORKFLOW_META_LITERAL');out[key]=literal(p.value);}return out;}
 throw Error('WORKFLOW_META_LITERAL: metadata must contain only pure literals');
}
export function parseMeta(source:string,filename?:string){
 const ast=parse(source,{ecmaVersion:2022,sourceType:'module',allowReturnOutsideFunction:true,allowAwaitOutsideFunction:true});const first:any=ast.body[0];
 if(first?.type!=='ExportNamedDeclaration'||first.declaration?.type!=='VariableDeclaration'||first.declaration.kind!=='const'||first.declaration.declarations.length!==1||first.declaration.declarations[0].id.name!=='meta')throw Error('WORKFLOW_META_HEADER: start with export const meta = {...}');
 const meta=literal(first.declaration.declarations[0].init) as WorkflowMeta;
 if(!meta||typeof meta!=='object'||Array.isArray(meta)||typeof meta.name!=='string'||typeof meta.description!=='string'||!meta.description.trim()||Object.keys(meta).some(k=>!['name','description','whenToUse','phases'].includes(k))||meta.whenToUse!==undefined&&typeof meta.whenToUse!=='string'||meta.phases!==undefined&&(!Array.isArray(meta.phases)||!meta.phases.every(p=>typeof p==='string'||p&&typeof p==='object'&&typeof p.title==='string'&&(p.detail===undefined||typeof p.detail==='string')&&Object.keys(p).every(k=>['title','detail'].includes(k)))))throw Error('WORKFLOW_META_FIELDS');
 workflowName(meta.name);if(filename!==undefined&&meta.name!==filename)throw Error('WORKFLOW_META_NAME: name must match filename');return {meta,end:first.end,body:source.slice(first.end)};
}
export function stripMeta(source:string){const ast=parse(source,{ecmaVersion:2022,sourceType:'module',allowReturnOutsideFunction:true,allowAwaitOutsideFunction:true});return ast.body.some(n=>n.type==='ExportNamedDeclaration')?parseMeta(source).body:source;}
