/** Serializable project roadmap DTOs shared by backend and sidebar. Timestamps are Unix milliseconds. */
export type MilestoneStatus = 'planned'|'in_progress'|'implemented'|'verified'|'unstable'|'blocked';
/** Recovery intents are bound to the named milestone, never a downstream bypass. */
export type RoadmapIntent = 'implementation'|'verification'|'repair';
/** Persisted policy. Omitted fields use these safe defaults, including on older roadmaps. */
export interface RoadmapProgression {dependencyPolicy:'verified';verifyExistingFirst:string[];repairTargets:string[]}
/** Recorded evidence only: this does not inspect Git ancestry, deployed state, or branch availability. */
export interface MilestoneReadiness {individuallyVerified:boolean;dependenciesVerified:boolean;sourceEvidenceReady:boolean;implementationAllowed:boolean;dependencyBlockers:string[];verifyFirstBlockers:string[];sourceBlockers:string[];deployReadiness:'not_assessed'}
export type EvidenceKind = 'note'|'implementation'|'verification_passed'|'verification_failed'|'run_succeeded'|'run_failed'|'run_stopped';
export interface Evidence {kind:EvidenceKind;summary:string;runId?:string;attemptId?:string;supersedes?:string;branch?:string;commit?:string;at:number;acceptance?:string[];checks?:{command:string;exitCode:number}[];retires?:{command:string;reason:string}[];verifiedRevision?:number}
export interface Milestone {id:string;title:string;goal:string;acceptance:string[];dependsOn:string[];status:MilestoneStatus;phase?:string;evidence:Evidence[];runIds:string[];branch?:string;commit?:string;scopeKey?:string;readiness?:MilestoneReadiness}
export interface RoadmapHistory {revision:number;reason:string;change:string;at:number}
export interface Roadmap {id:string;title:string;specRef:string;revision:number;createdAt:number;updatedAt:number;milestones:Milestone[];history:RoadmapHistory[];historyTotal?:number;storage?:{bytes:number;limit:number};progression?:RoadmapProgression}
export interface RoadmapList {roadmaps:Roadmap[];selectedRoadmapId?:string;enabled:boolean}
export interface RoadmapBinding {roadmapId:string;milestoneId:string;intent?:RoadmapIntent}
export type RoadmapOperation = 'list'|'get'|'history'|'create'|'select'|'update'|'milestone-update'|'link-run';
