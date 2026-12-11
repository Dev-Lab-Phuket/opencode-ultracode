import {parse} from 'acorn';
import {stripMeta} from '../library/meta';
export function validateSource(source:string):void{
 if(typeof source!=='string'||Buffer.byteLength(source)>262144||source.includes('\0'))throw Error('SOURCE_LIMIT');
 source=stripMeta(source);
 const prefix="(async function(args){'use strict';\n",suffix='\n})';
 const ast=parse(prefix+source+suffix,{ecmaVersion:2022,sourceType:'script'});
 if(ast.body.length!==1||ast.body[0].type!=='ExpressionStatement'||ast.body[0].expression.type!=='FunctionExpression'||ast.body[0].expression.start!==1||ast.body[0].expression.end!==prefix.length+source.length+suffix.length-1)throw Error('BODY_ONLY');
 // Parsing checks wrapper boundaries without running source for metadata.
}
