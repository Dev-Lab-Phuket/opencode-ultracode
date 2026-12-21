/**
 * deep-code-review — multi-dimension change review with adversarial verification
 * ==============================================================================
 *
 * USE CASE
 *   Pre-merge review of a non-trivial change set. A single reviewer reading a
 *   large diff dilutes attention across every concern at once; this workflow
 *   gives each concern (correctness, security, performance, test coverage,
 *   API design) a dedicated reviewer with full attention, then subjects every
 *   finding to an adversarial skeptic before it reaches the report. The result
 *   is a short list of findings you can trust, instead of a long list you
 *   have to re-review yourself.
 *
 * WHEN TO USE
 *   - Before merging a branch or opening a PR on anything non-trivial
 *   - Reviewing someone else's PR when the stakes justify multi-agent cost
 *   - As a nightly gate on a shared integration branch
 *
 * ARGS
 *   { target?: string, dimensions?: string[], contract?: object | string }
 *   - target: what to review, in plain language or git terms. Examples:
 *       "HEAD~3..HEAD", "the diff between main and feature/auth",
 *       "uncommitted changes". Default: uncommitted changes, falling back
 *       to the latest commit if the tree is clean.
 *   - dimensions: subset of dimension keys to run (default: all five).
 *
 * PATTERNS DEMONSTRATED
 *   - Dimension fan-out: independent reviewers per concern
 *   - Barrier-then-dedupe: a deliberate barrier after review so overlapping
 *     findings from different dimensions are merged BEFORE the expensive
 *     verification pass (the one case where a barrier beats a pipeline)
 *   - Adversarial verification: every finding faces a skeptic prompted to
 *     refute it; unresolved claims are reported separately
 *   - Structured output schemas at every agent boundary
 *
 * COST PROFILE
 *   1 scope + up to 5 reviewers + 1 verifier per deduped finding + 1 synthesis.
 *   A typical mid-size diff lands at 10-15 agents.
 *
 * OUTPUT
 *   { target, confirmed: [...], rejected: [...], report: "markdown" }
 */

export const meta = {
  name: 'deep-code-review',
  description: 'Review a change set across five dimensions, adversarially verify every finding, and synthesize a ranked report',
  whenToUse: 'Pre-merge review of a branch, PR, or uncommitted change set when you want findings you can trust without re-reviewing them yourself',
  phases: [
    { title: 'Scope', detail: 'resolve the diff and summarize what changed' },
    { title: 'Review', detail: 'one dedicated reviewer per dimension' },
    { title: 'Verify', detail: 'adversarial skeptic per deduped finding' },
    { title: 'Synthesize', detail: 'rank confirmed findings into a report' },
  ],
}

// ---------------------------------------------------------------------------
// Schemas — every agent boundary returns validated structure, never free text
// that downstream stages would have to re-parse.
// ---------------------------------------------------------------------------

const SCOPE_SCHEMA = {
  type: 'object',
  required: ['diffCommand', 'files', 'summary'],
  properties: {
    diffCommand: { type: 'string', description: 'exact git command that reproduces the reviewed diff' },
    files: { type: 'array', items: { type: 'string' } },
    summary: { type: 'string', description: '2-4 sentences on what the change does' },
    riskNotes: { type: 'string', description: 'anything unusually risky a reviewer should weight' },
  },
}

const FINDINGS_SCHEMA = {
  type: 'object',
  required: ['findings'],
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['title', 'file', 'severity', 'evidence', 'failureScenario'],
        properties: {
          title: { type: 'string' },
          file: { type: 'string' },
          line: { type: 'number' },
          severity: { enum: ['critical', 'high', 'medium', 'low'] },
          evidence: { type: 'string', description: 'the exact code and reasoning that supports the claim' },
          failureScenario: { type: 'string', description: 'concrete inputs/state -> wrong outcome' },
        },
      },
    },
  },
}

const VERDICT_SCHEMA = {
  type: 'object',
  required: ['refuted', 'reasoning'],
  properties: {
    refuted: { enum: [true, false, null] },
    reasoning: { type: 'string' },
    adjustedSeverity: { enum: ['critical', 'high', 'medium', 'low'] },
  },
}

// ---------------------------------------------------------------------------
// Dimensions — each reviewer sees the same diff through a different lens.
// Prompts state what to IGNORE as much as what to find: a security reviewer
// that also reports style nits duplicates the other reviewers' work.
// ---------------------------------------------------------------------------

const ALL_DIMENSIONS = [
  {
    key: 'correctness',
    charter: 'Logic errors, off-by-ones, broken edge cases, race conditions, wrong assumptions about inputs or state. Ignore style, naming, and anything that cannot produce a wrong result at runtime.',
  },
  {
    key: 'security',
    charter: 'Injection, authn/authz gaps, secrets in code, unsafe deserialization, path traversal, SSRF, missing input validation at trust boundaries. Ignore theoretical issues with no reachable attack path in this codebase.',
  },
  {
    key: 'performance',
    charter: 'N+1 queries, accidental O(n^2), unbounded memory growth, sync work on hot paths, missing pagination or caching where the data size clearly demands it. Ignore micro-optimizations with no measurable impact.',
  },
  {
    key: 'tests',
    charter: 'Changed behavior with no covering test, tests that assert the wrong thing, tests deleted or weakened by this change, missing failure-path coverage. Ignore coverage gaps in code this diff does not touch.',
  },
  {
    key: 'api-design',
    charter: 'Breaking changes to public interfaces, confusing or inconsistent naming versus the surrounding codebase, leaky abstractions, error contracts that silently changed. Ignore internals with no external consumers.',
  },
]

// ---------------------------------------------------------------------------
// Phase 1: Scope — one cheap agent resolves "what are we reviewing" once, so
// five reviewers don't each burn tokens rediscovering the diff.
// ---------------------------------------------------------------------------

const dimensions = args?.dimensions
if (dimensions !== undefined && (!Array.isArray(dimensions) || !dimensions.every(key => typeof key === 'string'))) {
  return { error: 'deep-code-review requires args.dimensions to be an array of strings when supplied.' }
}

phase('Scope')

const contract = args?.contract
const contractContext = contract === undefined ? '' : `\n     Approved contract (requirements, acceptance criteria, design and ownership): ${JSON.stringify(contract)}`
const verdictSchema = !contractContext ? VERDICT_SCHEMA : {
  ...VERDICT_SCHEMA,
  required: [...VERDICT_SCHEMA.required, 'inContract', 'recommend'],
  properties: { ...VERDICT_SCHEMA.properties,
    inContract: { type: 'boolean' }, recommend: { enum: ['fix', 'decline', 'replan'] },
    // Only findings with a verified contract link and an owner-local fix can be repaired automatically.
    requirement: { type: 'string' }, fixPaths: { type: 'array', items: { type: 'string' } }, receipt: { type: 'string' },
  },
}

const target = (args && args.target) ||
  'the uncommitted working-tree changes (staged and unstaged); if the working tree is clean, review the most recent commit instead'

const scope = await agent(
  `You are scoping a code review. Target: ${target}.
   Resolve this to a concrete git diff, read it, and report: the exact diff command,
   the list of changed files, a 2-4 sentence summary of what the change does, and
   any notes on unusually risky areas. Do not review the code itself.`,
  { label: 'scope', effort: 'low', schema: SCOPE_SCHEMA },
)

const unsupported = dimensions?.filter(key => !ALL_DIMENSIONS.some(d => d.key === key)) || []
const dimensionGap = unsupported.length ? `Unsupported review dimensions: ${unsupported.join(', ')}.` : ''
if (!scope || scope.files.length === 0) {
  const report = scope ? 'Nothing to review: no diff found for the given target.' : 'Review incomplete: scope unavailable.'
  return { target, confirmed: [], rejected: [], unresolved: [], reviewIncomplete: !scope || !!dimensionGap,
    report: [report, dimensionGap].filter(Boolean).join(' ') }
}
log(`Reviewing ${scope.files.length} files: ${scope.summary}`)

// ---------------------------------------------------------------------------
// Phase 2: Review — dimension fan-out. This is a deliberate BARRIER, not a
// pipeline: correctness and security reviewers frequently surface the same
// underlying defect, and verifying a duplicate costs a whole agent. Deduping
// requires every dimension's findings at once, so we wait for all of them.
// ---------------------------------------------------------------------------

phase('Review')

const wanted = dimensions ? ALL_DIMENSIONS.filter(d => dimensions.includes(d.key)) : ALL_DIMENSIONS
if (!wanted.length) {
  return { target, confirmed: [], rejected: [], unresolved: [], reviewIncomplete: true,
    report: dimensionGap || 'Review incomplete: no review dimensions selected.' }
}

const reviews = await parallel(wanted.map(dim => () =>
  agent(
    `You are the ${dim.key} reviewer for a code change.
     Reproduce the diff with: ${scope.diffCommand}
     Change summary: ${scope.summary}
     Risk notes: ${scope.riskNotes || 'none'}

     Your charter: ${dim.charter}${contractContext}

     Read the diff and enough surrounding code to judge it in context. Report only
     findings inside your charter, each with concrete evidence and a failure
     scenario. An empty findings list is a perfectly good answer — do not invent
     findings to seem thorough.`,
    { label: `review:${dim.key}`, schema: FINDINGS_SCHEMA },
  ),
))

// Dedupe by (file, line-bucket) in plain code — no agent needed for a merge
// this mechanical. Same file within ~5 lines = same underlying issue; keep the
// higher-severity copy.
const SEV_RANK = { critical: 0, high: 1, medium: 2, low: 3 }
const byKey = new Map()
for (const review of reviews.filter(Boolean)) {
  for (const f of review.findings) {
    const key = `${f.file}:${Math.floor((f.line || 0) / 5)}`
    const existing = byKey.get(key)
    if (!existing || SEV_RANK[f.severity] < SEV_RANK[existing.severity]) byKey.set(key, f)
  }
}
const deduped = [...byKey.values()]
log(`${reviews.filter(Boolean).flatMap(r => r.findings).length} raw findings -> ${deduped.length} after dedupe`)

const coverageGap = [dimensionGap, reviews.some(r => !r) ? 'Some dimensions did not return.' : ''].filter(Boolean).join(' ')
const reviewIncomplete = !!coverageGap
if (deduped.length === 0) {
  return { target, confirmed: [], rejected: [], unresolved: [], reviewIncomplete,
    report: reviewIncomplete ? `Review incomplete: ${coverageGap}` : `Reviewed ${scope.files.length} files across ${wanted.length} dimensions. No findings.` }
}

// ---------------------------------------------------------------------------
// Phase 3: Verify — one adversarial skeptic per finding, all concurrent.
// A finding is confirmed only if it survives the skeptic's attempt to refute
// it. An unavailable or inconclusive verdict is unresolved, not refuted.
// ---------------------------------------------------------------------------

phase('Verify')

const verified = await parallel(deduped.map(f => () =>
  agent(
    `A code reviewer claims this defect exists. Your job is to REFUTE it.

     Claim: ${f.title} (${f.severity})
     Location: ${f.file}${f.line ? ':' + f.line : ''}
     Evidence: ${f.evidence}
     Failure scenario: ${f.failureScenario}
     Diff under review: ${scope.diffCommand}${contractContext}

     Read the actual code. Check whether the failure scenario can really occur:
     look for guards the reviewer missed, callers that make the input impossible,
     tests that already cover it. Set refuted to true only with evidence against the claim,
     null if unresolved, or false if confirmed. Adjust severity if needed.${contractContext ? `
     For a confirmed claim, cite the specific approved requirement or acceptance
     criterion it violates (or the provision forbidding the concrete harm) in
     requirement as an exact copy of the approved field text. Set inContract accordingly.
     Recommend fix only if the smallest fix stays within the approved design and the finding owner's files; list all
     required fixPaths. Otherwise recommend decline or replan. Supply the exact check and outcome in receipt
     if the claim has no exact file:line. If neither is available, mark unresolved. Severity is not authorization.` : ''}`,
    { label: `verify:${f.file.split('/').pop()}`, effort: 'high', schema: verdictSchema },
  ).then(v => ({ ...f, verdict: v })),
))

const resolvedFinding = f => f?.verdict && f.verdict.refuted !== null &&
  (!contractContext || f.verdict.refuted || f.line > 0 || f.verdict.receipt?.trim())
const unresolved = deduped.flatMap((f, i) => resolvedFinding(verified[i]) ? [] : [verified[i] || f])
const resolved = verified.filter(resolvedFinding)
const survivors = resolved.filter(f => !f.verdict.refuted)
  .map(f => ({ ...f, severity: f.verdict.adjustedSeverity || f.severity }))
const rejected = resolved.filter(f => f.verdict.refuted)
log(`${survivors.length} findings confirmed, ${rejected.length} refuted, ${unresolved.length} unresolved`)

// ---------------------------------------------------------------------------
// Phase 4: Synthesize — one agent turns confirmed findings into a report a
// human can act on. It sees only survivors, so it cannot resurrect refuted
// claims.
// ---------------------------------------------------------------------------

phase('Synthesize')

const incomplete = [coverageGap, unresolved.length ? `${unresolved.length} finding(s) remain unresolved.` : ''].filter(Boolean).join(' ')
const report = survivors.length === 0
  ? `${rejected.length} candidate finding(s) refuted; none confirmed.`
  : await agent(
      `Write a code-review report in markdown for this change: ${scope.summary}
       Confirmed findings (already adversarially verified — do not re-litigate):
       ${JSON.stringify(survivors, null, 2)}
       Order by severity. For each: what is wrong, why it matters, and a concrete
       suggested fix. End with a one-paragraph overall assessment. Return only the
       markdown.`,
      { label: 'report', effort: 'low' },
    ).catch(() => null)
const summary = typeof report === 'string' && report.trim() ? report
  : `Report synthesis unavailable. ${survivors.length} confirmed finding(s); ${rejected.length} refuted.`

return {
  target,
  confirmed: survivors.sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity]),
  rejected: rejected.map(f => ({ title: f.title, file: f.file, why: f.verdict.reasoning })),
  unresolved, reviewIncomplete,
  report: [summary, incomplete].filter(Boolean).join('\n\n'),
}
