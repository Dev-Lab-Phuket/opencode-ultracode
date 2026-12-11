# Permission recovery

A native permission request lost during a host process restart cannot be restored through the public API: pending requests contain an in-memory executor. Reconnecting a client to the same live host is different; its pending request can still be listed and answered.

## Automatic continuation

Ultracode automatically continues the same verified writer child using a new journaled restart prompt. It does not restore the lost request or directly invoke the old tool. The agent inspects files and makes new calls with fresh native permission checks. If continuation is impossible, confirmed interruption permits a null result; unconfirmed interruption fails the run and retains workspace exclusion.

Stable input IDs deduplicate admission, not tool effects. A tool marked `executed:false` is not proof that no local effect occurred. Interruption and idle acknowledgements alone do not settle unknown effects.

## Explicit restart

1. Request interruption and inspect the original input, tool activity and correlated terminal state.
2. Preserve unresolved effects. Unknown settlement fails the affected run; fresh approval cannot prove that external effects stopped. Other runs are not blocked by workspace leases.
3. Only after confirmed terminal settlement may the restart contract allocate fresh attempt/session/input IDs, consume attempt budget, revalidate authority and request permissions normally.

Never synthesize permission metadata using old source IDs, edit native history, or call tool implementations directly to bypass a lost request. A new permission assertion is a separate request, not reconnection to the old executor.

Contributor tests: `bun test test/host/permission-recovery.test.ts`. Tests use a local mock provider and owned host processes without changing user configuration or managed services.
