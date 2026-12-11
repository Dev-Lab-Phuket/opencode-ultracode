import {object} from '../contracts/json';
import {unresolvedFailure} from './evidence';
import type {Milestone,Roadmap,RoadmapBinding,RoadmapProgression} from './types';

export const progressionProperties={type:'object',properties:{dependencyPolicy:{type:'string',enum:['verified']},verifyExistingFirst:{type:'array',maxItems:100,items:{type:'string'}},repairTargets:{type:'array',maxItems:100,items:{type:'string'}}},additionalProperties:false} as const;
/** There is deliberately no unchecked dependency mode. Recovery targets are milestone IDs. */
export function progression(value:unknown,milestones:Milestone[]):RoadmapProgression {
 const v=value===undefined?{}:object(value);
 if(Object.keys(v).some(k=>!['dependencyPolicy','verifyExistingFirst','repairTargets'].includes(k))||(v.dependencyPolicy!==undefined&&v.dependencyPolicy!=='verified'))throw Error('ROADMAP_PROGRESSION_POLICY');
 const targets=(key:string)=>{const ids=v[key]??[];if(!Array.isArray(ids)||ids.length>100||ids.some(id=>typeof id!=='string'||!milestones.some(m=>m.id===id)))throw Error('ROADMAP_PROGRESSION_TARGET');return [...new Set(ids)] as string[];};
 return {dependencyPolicy:'verified',verifyExistingFirst:targets('verifyExistingFirst'),repairTargets:targets('repairTargets')};
}
export function prerequisites(r:Roadmap,m:Milestone):Milestone[]{
 const seen=new Set<string>(),result:Milestone[]=[];
 const visit=(id:string)=>{if(seen.has(id))return;seen.add(id);const dep=r.milestones.find(m=>m.id===id);if(!dep)throw Error('ROADMAP_DEPENDENCY_MISSING');result.push(dep);dep.dependsOn.forEach(visit);};
 m.dependsOn.forEach(visit);return result;
}
const verified=(m:Milestone)=>m.status==='verified'&&!unresolvedFailure(m);
export const progressionError=(error:unknown)=>/ROADMAP_(DEPENDENCIES_UNVERIFIED|VERIFY_EXISTING_FIRST|RECOVERY_TARGET_VERIFIED|REPAIR_TARGET_REQUIRED|VERIFICATION_TARGET_REQUIRED|IMPLEMENTATION_TARGET_VERIFIED)/.test(String(error));
/** Pure projection: neither verification status nor durable evidence is modified by a read. */
export function withReadiness(r:Roadmap):Roadmap {
 const policy=progression(r.progression,r.milestones);r.progression=policy;
 const verifyFirstBlockers=policy.verifyExistingFirst.filter(id=>!verified(r.milestones.find(m=>m.id===id)!));
 for(const m of r.milestones){
  const deps=prerequisites(r,m),dependencyBlockers=deps.filter(d=>!verified(d)).map(d=>d.id);
  const sourceBlockers=[m,...deps].filter(d=>{const e=d.evidence.filter(e=>e.kind==='verification_passed').at(-1);return !verified(d)||!d.branch||!d.commit||!e||e.branch!==d.branch||e.commit!==d.commit;}).map(d=>d.id);
  m.readiness={individuallyVerified:verified(m),dependenciesVerified:!dependencyBlockers.length,sourceEvidenceReady:!sourceBlockers.length,implementationAllowed:!verified(m)&&!dependencyBlockers.length&&!verifyFirstBlockers.length,dependencyBlockers,verifyFirstBlockers:[...verifyFirstBlockers],sourceBlockers,deployReadiness:'not_assessed'};
 }
 return r;
}
export function assertProgression(r:Roadmap,binding:RoadmapBinding){
 const m=withReadiness(r).milestones.find(m=>m.id===binding.milestoneId);if(!m)throw Error('ROADMAP_MILESTONE_NOT_FOUND');
 const intent=binding.intent??'implementation';
 if(!['implementation','verification','repair'].includes(intent))throw Error('ROADMAP_INTENT');
 if(intent==='implementation'&&verified(m))throw Error('ROADMAP_IMPLEMENTATION_TARGET_VERIFIED: '+m.id+' is already verified. Explicitly reopen the milestone with milestone-update and a reason, then use roadmapIntent verification or repair for narrowly scoped recovery.');
 if(intent==='implementation'){if(m.readiness!.verifyFirstBlockers.length)throw Error('ROADMAP_VERIFY_EXISTING_FIRST: '+m.readiness!.verifyFirstBlockers.join(', '));if(m.readiness!.dependencyBlockers.length)throw Error('ROADMAP_DEPENDENCIES_UNVERIFIED: '+m.readiness!.dependencyBlockers.join(', '));return;}
 const policy=r.progression!,prerequisite=r.milestones.some(other=>other.id!==m.id&&prerequisites(r,other).some(d=>d.id===m.id));
 // Repair/verification runs count only for this unresolved target, never for its consumers.
 if(verified(m))throw Error('ROADMAP_RECOVERY_TARGET_VERIFIED');
 if(intent==='repair'&&!policy.repairTargets.includes(m.id)&&!prerequisite&&!policy.verifyExistingFirst.includes(m.id))throw Error('ROADMAP_REPAIR_TARGET_REQUIRED');
 if(intent==='verification'&&!policy.verifyExistingFirst.includes(m.id)&&!policy.repairTargets.includes(m.id)&&!prerequisite&&(m.status==='planned'||m.readiness!.dependencyBlockers.length||m.readiness!.verifyFirstBlockers.length))throw Error('ROADMAP_VERIFICATION_TARGET_REQUIRED');
 if(m.readiness!.verifyFirstBlockers.length&&!policy.repairTargets.includes(m.id)&&!m.readiness!.verifyFirstBlockers.some(id=>id===m.id||prerequisites(r,r.milestones.find(m=>m.id===id)!).some(d=>d.id===m.id)))throw Error('ROADMAP_VERIFY_EXISTING_FIRST: '+m.readiness!.verifyFirstBlockers.join(', '));
}
