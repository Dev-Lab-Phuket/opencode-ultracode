import {resolveModule} from '@opencode/util/runtime-import';
const directory=process.argv[2];
for(const specifier of [directory+'/tui',directory+'/src/tui/index.tsx',directory+'/dist/tui.js']){try{console.info(specifier,resolveModule(specifier,directory));}catch(error){console.info(specifier,String(error));}}
