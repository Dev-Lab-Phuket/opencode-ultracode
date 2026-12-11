import solid from '@opentui/solid/bun-plugin';
export async function buildTui(){
 const result=await Bun.build({entrypoints:[new URL('../src/tui/index.tsx',import.meta.url).pathname],outdir:new URL('../dist',import.meta.url).pathname,naming:'tui.js',target:'bun',format:'esm',plugins:[solid],external:['@opencode/plugin/tui','solid-js','solid-js/*','@opentui/core','@opentui/solid']});
 if(!result.success)throw new AggregateError(result.logs,'TUI_BUILD_FAILED');
}
if(import.meta.main)await buildTui();
