// Bounded development inspection of the installed WASM export table; no guest execution.
const path = new URL('../../node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.wasm', import.meta.url);
const bytes = await Bun.file(path).arrayBuffer();
const module = await WebAssembly.compile(bytes);
const exports = WebAssembly.Module.exports(module);
console.info(JSON.stringify({ count:exports.length, tracker:exports.filter(x=>/rejection|promise|table|stack/i.test(x.name)), imports:WebAssembly.Module.imports(module).filter(x=>/rejection|promise/i.test(x.name)) }));

export {};
