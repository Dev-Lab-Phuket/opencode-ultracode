import type {Milestone,MilestoneStatus,Roadmap,RoadmapList} from './types';
import {currentFailures} from './evidence';
import {withReadiness} from './progression';
// withReadiness decorates in place; isolate that decoration so views are pure.
const readyRoadmap=(roadmap:Roadmap)=>withReadiness({...roadmap,milestones:roadmap.milestones.map(m=>({...m}))});

/** Bound presentation prose without rewriting the durable evidence trail. */
export const clipSummary=(value:string,limit:number)=>value.length>limit?value.slice(0,limit-1)+'…':value;
export function failureSummaries(milestone:Milestone){return currentFailures(milestone).map(({kind,summary,runId,at,checks})=>({kind,summary:clipSummary(summary,280),...(runId!==undefined?{runId}:{}),at,...(checks?{checks:checks.filter(check=>check.exitCode!==0).map(({command,exitCode})=>({command,exitCode}))}:{})}));}
/** Lead-facing readiness: blocker lists plus the two flags status does not already imply. */
// Source blockers on an unverified milestone always include itself and repeat dependency blockers, so list them only once it is verified.
function compactReadiness(r:NonNullable<Milestone['readiness']>,status:Milestone['status']){return {implementationAllowed:r.implementationAllowed,...(r.dependencyBlockers.length?{dependencyBlockers:r.dependencyBlockers}:{}),...(r.verifyFirstBlockers.length?{verifyFirstBlockers:r.verifyFirstBlockers}:{}),...(status==='verified'&&r.sourceBlockers.length?{sourceBlockers:r.sourceBlockers}:{})};}
export function milestoneSummary(milestone:Milestone){
 const {id,title,status,phase,branch,commit,dependsOn,evidence,runIds}=milestone,readiness=compactReadiness(milestone.readiness!,status);
 const outcome=evidence.filter(e=>['run_succeeded','run_failed','run_stopped'].includes(e.kind)).at(-1);
 const verification=evidence.filter(e=>e.kind==='verification_passed'||e.kind==='verification_failed').at(-1);
 return {id,title,status,...(phase!==undefined?{phase}:{}),...(branch!==undefined?{branch}:{}),...(commit!==undefined?{commit}:{}),dependsOn,readiness,evidenceCount:evidence.length,runCount:runIds.length,latestRunIds:runIds.slice(-3),
  ...(outcome?{latestOutcome:{kind:outcome.kind,...(outcome.runId!==undefined?{runId:outcome.runId}:{}),...(outcome.attemptId!==undefined?{attemptId:outcome.attemptId}:{}),at:outcome.at}}:{}),
  ...(verification?{latestVerification:{summary:clipSummary(verification.summary,280),...(verification.branch!==undefined?{branch:verification.branch}:{}),...(verification.commit!==undefined?{commit:verification.commit}:{}),at:verification.at,checks:verification.checks?.length??0,...(verification.verifiedRevision!==undefined?{verifiedRevision:verification.verifiedRevision}:{})}}:{}),currentFailures:failureSummaries(milestone)};
}
export function statusCounts(roadmap:Roadmap){const counts:Record<MilestoneStatus,number>={planned:0,in_progress:0,implemented:0,verified:0,unstable:0,blocked:0};for(const m of roadmap.milestones)counts[m.status]++;return counts;}
function roadmapHeader(roadmap:Roadmap){const {id,title,specRef,revision,updatedAt,storage}=roadmap;return {id,title,specRef,revision,updatedAt,statusCounts:statusCounts(roadmap),storage};}
export function roadmapSummary(roadmap:Roadmap){const ready=readyRoadmap(roadmap);return {...roadmapHeader(ready),createdAt:ready.createdAt,progression:ready.progression,historyTotal:ready.historyTotal??ready.history.length,milestones:ready.milestones.map(milestoneSummary),detail:'summary' as const};}
function findMilestone(roadmap:Roadmap,milestoneId:unknown){const milestone=roadmap.milestones.find(m=>m.id===milestoneId);if(!milestone)throw Error('ROADMAP_MILESTONE_NOT_FOUND');return milestone;}
/** before is an exclusive zero-based evidence index; each page remains chronological. */
export function milestoneDetail(roadmap:Roadmap,milestoneId:unknown,before?:unknown,limit:unknown=20){
 if(!Number.isSafeInteger(limit)||Number(limit)<1||Number(limit)>100)throw Error('ROADMAP_EVIDENCE_LIMIT');
 if(before!==undefined&&(!Number.isSafeInteger(before)||Number(before)<0))throw Error('ROADMAP_EVIDENCE_BEFORE');
 const milestone=findMilestone(readyRoadmap(roadmap),milestoneId),end=Math.min(before===undefined?milestone.evidence.length:Number(before),milestone.evidence.length),start=Math.max(0,end-Number(limit));
 return {roadmapId:roadmap.id,revision:roadmap.revision,milestone:{...milestoneSummary(milestone),readiness:milestone.readiness!,goal:milestone.goal,acceptance:milestone.acceptance,scopeKey:milestone.scopeKey,evidence:milestone.evidence.slice(start,end),evidenceTotal:milestone.evidence.length,...(start>0?{nextBefore:start}:{})}};
}
export function milestoneAcknowledgement(roadmap:Roadmap,milestoneId:unknown){return {roadmapId:roadmap.id,revision:roadmap.revision,updatedAt:roadmap.updatedAt,storage:roadmap.storage,milestone:milestoneSummary(findMilestone(readyRoadmap(roadmap),milestoneId))};}
export function roadmapListSummary(list:RoadmapList){return {enabled:list.enabled,...(list.selectedRoadmapId!==undefined?{selectedRoadmapId:list.selectedRoadmapId}:{}),roadmaps:list.roadmaps.map(r=>({...roadmapHeader(r),milestoneCount:r.milestones.length}))};}
/** Sidebar has no plan or evidence payloads; failure folding is shared with lead summaries. */
export function sidebarRoadmapList(list:RoadmapList){return {enabled:list.enabled,...(list.selectedRoadmapId!==undefined?{selectedRoadmapId:list.selectedRoadmapId}:{}),roadmaps:list.roadmaps.map(roadmap=>{const ready=readyRoadmap(roadmap);return {id:ready.id,title:ready.title,specRef:ready.specRef,revision:ready.revision,updatedAt:ready.updatedAt,milestones:ready.milestones.map(m=>{const lastVerifiedAt=m.evidence.filter(e=>e.verifiedRevision!==undefined).at(-1)?.at,unresolved=m.status==='unstable'||m.status==='blocked';
  // Only the two flags the panel renders, and run IDs only where a failure reason can be matched to a visible card.
  return {id:m.id,title:m.title,status:m.status,readiness:{dependenciesVerified:m.readiness!.dependenciesVerified,sourceEvidenceReady:m.readiness!.sourceEvidenceReady},runIds:unresolved?m.runIds.slice(-SIDEBAR_RUN_IDS):[],currentFailures:unresolved?failureSummaries(m):[],...(lastVerifiedAt!==undefined?{lastVerifiedAt}:{})};})};})};}
const SIDEBAR_RUN_IDS=20;
export type SidebarRoadmapList=ReturnType<typeof sidebarRoadmapList>;
export type SidebarRoadmap=SidebarRoadmapList['roadmaps'][number];
export type MilestoneSummary=ReturnType<typeof milestoneSummary>;
export type RoadmapSummary=ReturnType<typeof roadmapSummary>;
export type MilestoneDetail=ReturnType<typeof milestoneDetail>;
export type MilestoneAcknowledgement=ReturnType<typeof milestoneAcknowledgement>;
