# Workflow script API

Scripts are plain JavaScript async function bodies. Top-level await and return are legal. There are no imports, Node APIs or filesystem access; agents perform I/O.

## Metadata

After optional whitespace and comments, declare a pure literal:

```js
export const meta = {
  name: "audit",
  description: "Audit selected paths",
  phases: [{title: "Scan", detail: "Collect evidence"}],
};
phase("Scan");
return await agent("Read the repository and report findings", {agentType: "reader"});
```

Metadata cannot contain variables, calls, spreads or interpolation. Saved names match filenames. Phase titles match exactly.

## Primitives

- `agent(prompt, opts)` returns final text, or a validated object when `schema` is supplied; terminal errors, skips, cancellations and unknown outcomes return `null` with reasons recorded. Filter nulls before consuming results. Unconfirmed interruption fails the run and retains workspace exclusion; see [recovery](recovery.md).
- Options: `label`, `phase`, `schema`, `effort`, `isolation`, `agentType`, `model`, `stallMs`. `stallMs` overrides the global 600000 ms stall window; it must be a positive safe integer no larger than 86400000. Six stalled attempts throw `agent stalled on all 6 attempts`; `parallel`/`pipeline` catch this as `null`. The default agent type is the plugin-owned writer/general role. Model selection follows configured role policy.
- Effort accepts `low`, `medium`, `high`, `xhigh`, `max`; omit to inherit defaults. Explicit role ceilings apply. Supported host variants pass through; unavailable xhigh/max map to the highest available ranked variant with a recorded note.
- `isolation: "worktree"` isolates overlapping parallel mutations.
- `parallel(thunks)` is a barrier over functions; callback failures become `null`.
- `pipeline(items, ...stages)` runs each item independently without stage barriers. Stages receive `(previousResult, originalItem, index)`. A thrown stage drops that item to `null`.
- `phase(title)` changes the current progress group; use explicit agent `phase` options in concurrent pipeline stages.
- `log(message)` records bounded progress text.
- `workflow(nameOrRef, args)` invokes a saved child. `workflow({scriptPath, args})` reads a generated script directly from authorized run/workflow directories; symlinks are refused. Children cannot compose grandchildren. Concurrent sibling children share the parent queue and budget. The saved-workflow catalog reaches the runtime in pages of at most 1 MiB before the script starts, so a project's total catalog size has no limit. A single saved file whose escaped source cannot fit one page fails with `WORKFLOW_FRAME_SIZE`, but only in the script that calls it.
- `args` is structured JSON, or undefined when omitted.

## Budget and limits

`budget.total` is undefined without a target; `budget.spent()` reports token usage and `budget.remaining()` returns Infinity without a target. Agent admission throws when spent reaches the total. Already-admitted calls can finish. Guard loops with `budget.total` before comparing remaining tokens.

Defaults: 16 concurrent agents, 1000 total agents, 4096 items per parallel/pipeline call. Excess concurrent calls queue.

Schemas support bounded local Draft 2020-12 assertions: type unions, properties, required, additionalProperties, items/prefixItems, bounds, enum/const, local references and compositions. Unknown annotation vocabulary is accepted. Remote references are refused.

## Determinism and lint

Date.now(), Math.random() and argumentless new Date() throw. Supply time and variation through args.

Use `ultracode_control` action `lint` with `input: {source, filename?}` for static syntax, pure metadata, name/phase drift, determinism and composition diagnostics. Saved workflows are linted on load and save. Warnings do not fail the gate.
