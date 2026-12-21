import {Database} from 'bun:sqlite';
import {join} from 'node:path';
import {Store} from '../../src/storage/store';
import {Controller,type DurableAdapter} from '../../src/supervisor/controller';
const [root,runId,point]=process.argv.slice(2);if(!root||!runId)throw Error('ARGS');
const store=await Store.open(root,join(root,'private'));store.acquire();
const effects=new Database(join(root,'effects.sqlite'));effects.exec('CREATE TABLE IF NOT EXISTS effects(attempt TEXT PRIMARY KEY,value TEXT NOT NULL)');
const adapter:DurableAdapter={async interruptPrepared(){return 'confirmed';},async create(p){effects.query('INSERT INTO effects VALUES(?,?)').run(p.attemptId,JSON.stringify({ok:true,output:p.spec.prompt,usage:null}));return {result:Promise.resolve({ok:true,output:p.spec.prompt,usage:null}),async interrupt(){return 'unknown';}};},async reconcile(p){const row=effects.query('SELECT value FROM effects WHERE attempt=?').get(p.attemptId) as {value:string}|null;return row?{status:'completed',value:JSON.parse(row.value)}:{status:'unknown'};}};
const c=new Controller(store,adapter,p=>{if(p===point)process.exit(77);});
try{const result=await c.execute(runId,store.get(runId).identity,{revision:'fixture'});console.info(JSON.stringify({state:result.state,error:result.error}));}catch(error){if(store.get(runId).state!=='needs_attention')throw error;console.info(JSON.stringify({state:'needs_attention',error:String(error)}));}finally{store.release();store.close();effects.close();}
