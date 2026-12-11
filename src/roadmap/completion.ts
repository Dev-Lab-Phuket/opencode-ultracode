import {hash} from '../storage/store';
import type {Milestone,Roadmap} from './types';
/** Stable across status/evidence changes, but not scope or recorded source revisions. */
export function roadmapScopeKey(r:Roadmap,m:Milestone){return hash({roadmapId:r.id,specRef:r.specRef,milestoneId:m.id,title:m.title,goal:m.goal,acceptance:m.acceptance,dependsOn:m.dependsOn,branch:m.branch??null,commit:m.commit??null});}
export function withScopeKeys(r:Roadmap):Roadmap{delete (r as Roadmap&{automaticRunId?:unknown}).automaticRunId;for(const m of r.milestones)m.scopeKey=roadmapScopeKey(r,m);return r;}
/** Only the explicit workflow final envelope is authoritative; do not search agent prose. */
export function completionVerification(value:unknown):unknown{if(!value||typeof value!=='object'||Array.isArray(value))return undefined;return (value as Record<string,unknown>).roadmapVerification;}
