import type {Context} from '@opencode/plugin/promise/plugin';
import type {ControlService} from '../control/service';
import {assertActionFamily} from '../control/actions';
import {object,canonical} from '../contracts/json';
import {RoadmapStore} from './store';
import {progressionProperties} from './progression';
export const roadmapProperties={sessionId:{type:'string'},operation:{type:'string',enum:['list','get','history','create','select','update','milestone-update','link-run']},roadmapId:{type:'string'},before:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:200},milestoneId:{type:'string'},runId:{type:'string'},expectedRevision:{type:'integer',minimum:1},reason:{type:'string',maxLength:4096},title:{type:'string',maxLength:240},specRef:{type:'string',maxLength:4096},progression:progressionProperties,milestones:{type:'array',maxItems:100,items:{type:'object'}},patch:{type:'object'}} as const;
type RoadmapView='compact'|'sidebar';
const listView=(list:ReturnType<RoadmapStore['list']>,view:RoadmapView)=>view==='sidebar'?sidebarRoadmapList(list):roadmapListSummary(list);
import {roadmapSummary,milestoneDetail,milestoneAcknowledgement,roadmapListSummary,sidebarRoadmapList} from './views';
export async function roadmapList(ctx:Context,service:ControlService,input:unknown,view:RoadmapView='compact'){const v=object(input);if(v.sessionId!==undefined){if(typeof v.sessionId!=='string')throw Error('ROADMAP_SESSION_REQUIRED');await assertActionFamily(ctx,service,v.sessionId,v.sessionId);}return listView(new RoadmapStore(service.store,ctx.options.roadmaps!==false).list(v.sessionId as string|undefined),view);}
/** RPC has no authenticated session in the host SDK; project/family checks and native permission evaluation remain mandatory. */
export async function roadmapRequest(ctx:Context,service:ControlService,input:unknown,toolSessionId?:string,view:RoadmapView='compact'){
 const v=object(input);if(Buffer.byteLength(canonical(v))>1048576)throw Error('ROADMAP_PAYLOAD_LIMIT');if(Object.keys(v).some(k=>!Object.hasOwn(roadmapProperties,k)))throw Error('ROADMAP_FIELD');
 const sessionId=toolSessionId??v.sessionId;if(typeof sessionId!=='string')throw Error('ROADMAP_SESSION_REQUIRED');if(toolSessionId&&v.sessionId!==undefined&&v.sessionId!==toolSessionId)throw Error('ROADMAP_SESSION_MISMATCH');
 await assertActionFamily(ctx,service,sessionId,sessionId);const store=new RoadmapStore(service.store,ctx.options.roadmaps!==false);
 if(v.operation==='list')return listView(store.list(sessionId),view);if(v.operation==='get'){const roadmap=store.get(v.roadmapId);return v.milestoneId!==undefined?milestoneDetail(roadmap,v.milestoneId,v.before,v.limit):roadmapSummary(roadmap);}if(v.operation==='history')return store.history(v.roadmapId,v.before,v.limit);if(!store.enabled)throw Error('ROADMAPS_DISABLED');
 await ctx.permission.assert({sessionID:sessionId,action:'ultracode.roadmap',resources:[typeof v.roadmapId==='string'?v.roadmapId:'create']});
 // RPC chooses sidebar only for list/select; detail and write receipts stay identical to the tool.
 switch(v.operation){case 'create':return roadmapSummary(store.create(v));case 'select':return listView(store.select(sessionId,v.roadmapId),view);case 'update':return roadmapSummary(store.update(v));case 'milestone-update':return milestoneAcknowledgement(store.milestoneUpdate(v),v.milestoneId);case 'link-run':{if(typeof v.runId!=='string')throw Error('RUN_ID_REQUIRED');const physical=service.resolve(v.runId),origin=String(service.store.head(physical).origin);await assertActionFamily(ctx,service,sessionId,origin);const result=store.link(v,service.stableId(physical));await service.observeRoadmap(physical);return milestoneAcknowledgement(store.get(result.id),v.milestoneId);}default:throw Error('ROADMAP_OPERATION');}
}
