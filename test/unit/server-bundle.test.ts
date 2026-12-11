import {test,expect} from 'bun:test';
import {parse} from 'acorn';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {Host} from '@opencode/plugin/host';
import {buildServer,serverBundle} from '../../scripts/build-server';
const root=fileURLToPath(new URL('../..',import.meta.url));
// OpenCode subscribes a file watcher to every module a plugin imports; the server must load as one file.
test('server plugin loads from one bundled module whose package paths resolve',async()=>{
 if(process.env.ULTRACODE_TEST_NATIVE_READY!=='1')await buildServer();
 const code=await Bun.file(serverBundle).text();
 const program=parse(code,{ecmaVersion:'latest',sourceType:'module'}) as unknown as {body:{type:string;source?:{value:string}}[]};
 const specifiers=program.body.filter(node=>node.type==='ImportDeclaration'||node.type==='ExportNamedDeclaration'||node.type==='ExportAllDeclaration').map(node=>node.source?.value).filter((value):value is string=>typeof value==='string');
 expect(specifiers.filter(value=>value.startsWith('.')||value.startsWith('/'))).toEqual([]);
 expect(code).not.toMatch(/import\(\s*["'`]\.{1,2}\//);
 // Every import.meta.url-relative path in the bundle must exist relative to the bundle, as it does from the sources.
 const relative=[...code.matchAll(/new URL\("([^"]+)", import\.meta\.url\)/g)].map(match=>match[1]!);
 expect(relative.length).toBeGreaterThanOrEqual(4);
 for(const path of relative)expect(existsSync(fileURLToPath(new URL(path,'file://'+serverBundle))),path).toBe(true);
 // The local-directory loader resolves root server.ts, which re-exports the bundle.
 expect(Host.resolve({directory:root}).server).toEndWith('/server.ts');
 expect(await Bun.file(root+'server.ts').text()).toContain("from './dist/server/server.js'");
 const plugin=(await import(serverBundle)).default as {id:string};
 expect(plugin.id).toBe('ultracode.server');
});
