import {Store} from '../../src/storage/store';import {join} from 'node:path';
const root=process.argv[2];const store=await Store.open(root,join(root,'private'));try{const owner=store.acquire();console.info(JSON.stringify(owner));if(process.argv[3]==='hold')await new Promise(()=>{});else{store.release();store.close();}}catch(e){console.error(String(e));process.exit(3);}
