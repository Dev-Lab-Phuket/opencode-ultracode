/** Trusted adapter evidence: no native session-create request was issued. */
export class CreationNotStarted extends Error {
 readonly dispatched=false;
 constructor(error:unknown){super(String(error));this.name='CreationNotStarted';}
}
export function modelAvailabilityTimeout(value:unknown):number {
 const timeout=value??30000;
 if(typeof timeout!=='number'||!Number.isSafeInteger(timeout)||timeout<0||timeout>300000)throw Error('MODEL_AVAILABILITY_TIMEOUT_RANGE');
 return timeout;
}
