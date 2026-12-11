import type {RuntimePhase} from '../runtime/runner';
import {workflowPhases,type Agent,type Phase,type Run} from '../tui/model';
/** Fold registrations and lifecycle updates without making child phases top-level. */
export function phaseTree(events: {type:string;payload:string}[], agents: Pick<Agent,"phase"|"state"|"displayState">[], runState:string): Phase[] {
 const nodes=new Map<string,Phase & {parent?:string}>();
 for(const event of events){if(event.type!=='PhaseRecorded')continue;const p=JSON.parse(event.payload) as RuntimePhase;
  if(p.name)nodes.set(p.id,{...p,state:p.kind==='workflow'?'running':'pending',children:[]});
  else if(nodes.has(p.id)&&p.state)nodes.get(p.id)!.state=p.state;
 }
 const roots:Phase[]=[];
 for(const node of nodes.values()){const parent=node.parent&&nodes.get(node.parent);if(parent)parent.children!.push(node);else roots.push(node);if(node.kind==='workflow'&&node.state==='running'&&['failed','stopped','cancelled'].includes(runState))node.state=runState;}
 return workflowPhases({phases:roots,agents} as Run).map(function clean(node):Phase {const {agents:_agents,children,...phase}=node;return {...phase,children:children.map(clean)};});
}
