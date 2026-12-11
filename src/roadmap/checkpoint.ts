import type {Store} from '../storage/store';
import {RoadmapStore} from './store';
import type {Roadmap} from './types';
import {envelopeProblem} from './envelope';
const MAX_LISTED=12;
function selected(store:Store,origin:string):Roadmap|undefined{
 if(!store.roadmaps)return;
 try{const roadmaps=new RoadmapStore(store),list=roadmaps.list(origin);return list.selectedRoadmapId?roadmaps.get(list.selectedRoadmapId):undefined;}catch{return;}
}
export const REJECTION_HEADING='## Roadmap verification rejected';
/** Tells the lead exactly why this run's roadmapVerification was not recorded and how to correct it. */
export const rejectionCause=(reason:string)=>reason.replace(/^Error: /,'').slice(0,800);
export function rejectionNotice(milestoneId:string,reason:string){
 return REJECTION_HEADING+'\nThis run returned roadmapVerification for milestone '+milestoneId+', but it did not verify the milestone: '+rejectionCause(reason)+'\nThe milestone is not verified. Fix the cause, then return a corrected top-level roadmapVerification from a bound verification run, or record verification_passed evidence with ultracode_control roadmap milestone-update. Do not create a new roadmap to work around this.\n\n';
}
/** Adds a rejection cause to a completion text: a new notice goes first, a distinct cause joins an existing notice, a known cause is left alone. */
export function withRejection(text:string,milestoneId:string,reason:string){
 const cause=rejectionCause(reason);if(text.includes(cause))return text;
 const at=text.indexOf(REJECTION_HEADING+'\n');if(at<0)return rejectionNotice(milestoneId,reason)+text;
 const after=at+REJECTION_HEADING.length+1;return text.slice(0,after)+'Additional cause: '+cause+'\n'+text.slice(after);
}
/** Failed checks settle their milestone as unstable; any other rejection leaves it awaiting verification. */
export const unrecordable=(rejection:string)=>!!rejection&&!rejection.includes('ROADMAP_COMPLETION_FAILED_CHECKS:');
/** The rejection section for a bound run whose returned roadmapVerification cannot verify its milestone; empty otherwise. */
export function roadmapRejection(store:Store,runId:string,envelope:unknown){
 if(envelope===undefined||!store.roadmaps)return '';
 try{const roadmaps=new RoadmapStore(store),binding=roadmaps.binding(runId);if(!binding)return '';const milestone=roadmaps.get(binding.roadmapId).milestones.find(m=>m.id===binding.milestoneId),problem=envelopeProblem(envelope,milestone?.acceptance);return problem?rejectionNotice(binding.milestoneId,problem):'';}catch{return '';}
}
/** Launch-reply note when a session tracks a roadmap but this launch is not bound to any milestone. */
export function untrackedLaunchNotice(store:Store,origin:string){
 const roadmap=selected(store,origin);if(!roadmap)return '';
 return ' Not tracked on roadmap "'+roadmap.title+'": this launch has no milestoneId. If it is milestone work, pass milestoneId on launches (or attach this run with ultracode_control roadmap link-run) so progress and verification are recorded.';
}
/** Checkpoint section naming milestones of the session's selected roadmap whose work finished without recorded verification. */
export function roadmapCheckpoint(store:Store,origin:string,current?:{runId:string;succeeded:boolean;verified:boolean;envelope?:unknown}){
 // A bound run whose roadmapVerification cannot be accepted must say so, even without a selected roadmap.
 const rejection=current?roadmapRejection(store,current.runId,current.envelope):'';
 const roadmap=selected(store,origin);if(!roadmap)return rejection;
 if(unrecordable(rejection))current={...current!,verified:false};
 return rejection+roadmapStatus(roadmap,store,current);
}
function roadmapStatus(roadmap:Roadmap,store:Store,current?:{runId:string;succeeded:boolean;verified:boolean}){
 // Delivery is prepared before this run's own outcome is observed, so count its bound milestone explicitly.
 let own:string|undefined;if(current?.succeeded&&!current.verified){try{const binding=new RoadmapStore(store).binding(current.runId);if(binding?.roadmapId===roadmap.id)own=binding.milestoneId;}catch{}}
 const waiting=roadmap.milestones.filter(m=>m.status==='implemented'||(m.id===own&&m.status!=='verified'));
 const blocked=roadmap.milestones.filter(m=>m.status==='unstable'||m.status==='blocked');
 const first=(roadmap.progression?.verifyExistingFirst??[]).filter(id=>!roadmap.milestones.find(m=>m.id===id)?.readiness?.individuallyVerified);
 const list=(ids:string[])=>ids.slice(0,MAX_LISTED).join(', ')+(ids.length>MAX_LISTED?' and '+(ids.length-MAX_LISTED)+' more':'');
 const nearLimit=roadmap.storage&&roadmap.storage.bytes>roadmap.storage.limit*0.75;
 if(!waiting.length&&!blocked.length&&!first.length&&!nearLimit)return '';
 const lines=[waiting.length||blocked.length||first.length?'## Roadmap awaiting verification':'## Roadmap storage'];
 if(nearLimit)lines.push('Roadmap "'+roadmap.title+'" is at '+Math.round(100*roadmap.storage!.bytes/roadmap.storage!.limit)+'% of its storage limit. Keep evidence summaries and notes concise; writes fail at the limit.');
 if(waiting.length)lines.push('Roadmap "'+roadmap.title+'": '+waiting.length+' milestone'+(waiting.length===1?' is':'s are')+' implemented but not verified: '+list(waiting.map(m=>m.id))+'.');
 if(blocked.length)lines.push('Unresolved prerequisites/work: '+list(blocked.map(m=>m.id+' ('+m.status+')'))+'. Repair and verify the exact source candidate; notes and downstream successes do not close these items.');
 if(first.length)lines.push('Verification-first constraint: '+list(first)+'. No new implementation until these targets are verified; use bound verification or prerequisite repair runs.');
 if(waiting.length||blocked.length||first.length)lines.push('Do not advance dependent work until every prerequisite and ancestor is verified. Finish each milestone with a top-level roadmapVerification, or record verified evidence with ultracode_control roadmap milestone-update (acceptance plus zero-exit check receipts) when automatic verification cannot apply. A corrected separate branch does not verify the original candidate. Readiness reports recorded evidence only, not deployment authorization.');
 return lines.join('\n')+'\n\n';
}
