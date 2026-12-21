import {Database} from 'bun:sqlite';
import {join} from 'node:path';
import {Store} from '../../src/storage/store';
import {Controller,type DurableAdapter} from '../../src/supervisor/controller';
const [root,runId,point,scenario]=process.argv.slice(2);if(!root||!runId)throw Error('ARGS');
const store=await Store.open(root,join(root,'private'));store.acquire();
const effects=new Database(join(root,'effects.sqlite'));effects.exec('CREATE TABLE IF NOT EXISTS effects(attempt TEXT PRIMARY KEY,value TEXT NOT NULL)');
const compacted=scenario==='compacted';
const adapter:DurableAdapter={async interruptPrepared(){return compacted?'unknown':'confirmed';},async create(p){const value=compacted?{ok:false as const,error:{code:'NATIVE_INPUT_HISTORY_UNAVAILABLE',message:'Native input history unavailable',retryable:false,outcomeCertainty:'unknown' as const},usage:null}:{ok:true as const,output:p.spec.prompt,usage:null};effects.query('INSERT INTO effects VALUES(?,?)').run(p.attemptId,JSON.stringify(value));return {result:Promise.resolve(value),async interrupt(){return 'unknown';}};},async reconcile(p){const row=effects.query('SELECT value FROM effects WHERE attempt=?').get(p.attemptId) as {value:string}|null;if(!row)return {status:'unknown'};const value=JSON.parse(row.value);return {status:value.ok?'completed':'failed',value};}};
const c=new Controller(store,adapter,p=>{if(p===point)process.exit(77);});
try{const result=await c.execute(runId,store.get(runId).identity,{revision:'fixture'});console.info(JSON.stringify({state:result.state,error:result.error}));}catch(error){if(store.get(runId).state!=='needs_attention')throw error;console.info(JSON.stringify({state:'needs_attention',error:String(error)}));}finally{store.release();store.close();effects.close();}
