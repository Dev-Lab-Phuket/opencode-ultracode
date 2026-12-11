/** Internal test seam. No environment/config override and no change to production defaults. */
export interface AdapterTiming {
 /** First (and fastest) settlement poll interval of a native attempt. */
 pollMs:number;interruptAttempts:number;
 /** Longest settlement poll interval, reached by doubling while the native session state is unchanged. */
 maxPollMs:number;
 /** Interval of the journal-only authority check while a native tool runs. */
 toolCheckMs:number;
 /** Minimum gap between full native re-reads (whole transcript) while a native tool runs. */
 toolFullCheckMs:number;
}
const defaults:AdapterTiming={pollMs:50,interruptAttempts:40,maxPollMs:1000,toolCheckMs:50,toolFullCheckMs:2000};
let timing=defaults;
export const adapterTiming=()=>timing;
/** Restore after each test; fixture plugins may install this in their disposable host. */
export function setAdapterTimingForTest(value:Partial<AdapterTiming>){
 const next={...defaults,...value};
 // A test that sets pollMs keeps a fixed interval unless it also sets maxPollMs.
 if(value.pollMs!==undefined&&value.maxPollMs===undefined)next.maxPollMs=next.pollMs;
 if(!Number.isFinite(next.pollMs)||next.pollMs<1||!Number.isInteger(next.interruptAttempts)||next.interruptAttempts<1||!Number.isFinite(next.maxPollMs)||next.maxPollMs<next.pollMs||!Number.isFinite(next.toolCheckMs)||next.toolCheckMs<1||!Number.isFinite(next.toolFullCheckMs)||next.toolFullCheckMs<0)throw Error('INVALID_TEST_TIMING');
 const previous=timing;timing=next;return ()=>{timing=previous;};
}
