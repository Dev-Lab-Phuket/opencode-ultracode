import type {Context} from '@opencode/plugin/promise/plugin';
import type {ControlService} from './service';
import {projectIdentity,assertActionFamily} from './actions';
import {object} from '../contracts/json';
import {retentionReport} from '../storage/retention-report';
import {runRetentionMaintenance} from '../storage/retention-store';
import {compactRetention} from '../storage/retention-compact';
/** Project-wide maintenance is restricted to a real root session, never an owned child. */
export async function retentionRequest(ctx:Context,service:ControlService,input:unknown,sessionID:string){
 const value=object(input);
 if(Object.keys(value).some(key=>!['operation','confirm','familyIds'].includes(key)))throw Error('RETENTION_FIELD');
 const ids=value.familyIds;if(ids!==undefined&&(!Array.isArray(ids)||ids.length<1||ids.length>100||ids.some(id=>typeof id!=='string'||id.length<1||id.length>256||!/^[-a-zA-Z0-9_.]+$/.test(id))||new Set(ids).size!==ids.length))throw Error('RETENTION_FAMILY_IDS');
 const operation=value.operation??'report';
 if(!['report','apply','compact'].includes(String(operation)))throw Error('RETENTION_OPERATION');
 if(value.confirm!==undefined&&typeof value.confirm!=='boolean')throw Error('RETENTION_CONFIRMATION_REQUIRED');
 await assertActionFamily(ctx,service,sessionID,sessionID);
 const session=await ctx.session.get({sessionID});
 if(session.parentID)throw Error('RETENTION_ROOT_SESSION_REQUIRED');
 if(await projectIdentity(session.location.directory)!==await projectIdentity(service.store.project))throw Error('ACTION_PROJECT_DENIED');
 service.store.assertOwner();
 if(operation==='report')return {...await retentionReport(service.store,ctx.options.retention,Date.now(),ids as string[]|undefined),scheduler:service.retentionScheduler?.status??null};
 if(value.confirm!==true)throw Error('RETENTION_CONFIRMATION_REQUIRED');
 await ctx.permission.assert({sessionID,action:'ultracode.maintenance',resources:['ultracode:project:maintenance']});
 service.store.assertOwner();
 if(operation==='apply')return runRetentionMaintenance(service.store,ctx.options.retention,Date.now,ids as string[]|undefined);
 return compactRetention(service.store,()=>service.runs().some(run=>service.isActive(run.physicalId)));
}
