import {test,expect} from 'bun:test';
import {parse} from 'acorn';
import {buildTui} from '../../scripts/build-tui';
import {Host} from '@opencode/plugin/host';
test('compiled TUI is plain JavaScript with external universal runtime and a local directory entrypoint',async()=>{
 if(process.env.ULTRACODE_TEST_NATIVE_READY!=='1')await buildTui();const code=await Bun.file(new URL('../../dist/tui.js',import.meta.url)).text();
 expect(()=>parse(code,{ecmaVersion:'latest',sourceType:'module'})).not.toThrow();
 expect(code).toContain('from "@opentui/solid"');expect(code).toContain('from "solid-js"');expect(code).toContain('from "@opencode/plugin/tui"');expect(code).not.toContain('jsx-runtime');
 expect(Host.resolve({directory:new URL('../..',import.meta.url).pathname}).tui).toEndWith('/tui.js');
});
