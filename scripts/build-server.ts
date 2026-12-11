/**
 * Bundle the server plugin into one module. OpenCode subscribes a file watcher to every module a plugin imports, so
 * loading ~100 source files per plugin instance floods the macOS file-event service; the bundle is a single file.
 * The output sits two directories below the package root, like the sources, so import.meta.url-relative package
 * paths (skills, workflows, native binaries) resolve identically from source and from the bundle.
 */
export const serverBundle=new URL('../dist/server/server.js',import.meta.url).pathname;
export async function buildServer(){
 const result=await Bun.build({entrypoints:[new URL('../src/server.ts',import.meta.url).pathname],outdir:new URL('../dist/server',import.meta.url).pathname,naming:'server.js',target:'bun',format:'esm',splitting:false,packages:'external',sourcemap:'linked'});
 if(!result.success)throw new AggregateError(result.logs,'SERVER_BUILD_FAILED');
}
if(import.meta.main)await buildServer();
