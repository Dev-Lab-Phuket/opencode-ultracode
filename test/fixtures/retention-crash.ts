import {Store} from '../../src/storage/store';
import {ControlService} from '../../src/control/service';
import {retentionFaults} from '../../src/storage/retention-faults';
const [root,point]=process.argv.slice(2);const store=await Store.open(root!,root!+'/data');store.acquire();new ControlService(store,{} as never);store.digests=false;
retentionFaults.set(store,at=>{if(at===point)process.kill(process.pid,'SIGKILL');});
store.retention({artifactBatch:1,protectNewest:1},()=>100*86400000,['crash']);
throw Error('CRASH_BOUNDARY_NOT_REACHED');
