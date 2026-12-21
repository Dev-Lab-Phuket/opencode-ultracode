/**
 * Run directly: this conductor composes prd-decompose and deep-code-review.
 * Args: stage='plan' takes prd, codebase? and maxModules?; stage='build' takes
 * approvedPlan, review? ('per-module', 'final' or 'none') and sizeReceipt?.
 * Returns a read-only proposal or a build with verification and decisionsNeeded.
 */

export const meta = {
  name: 'feature-factory',
  description: 'Propose a read-only feature plan, or implement and verify lead-approved disjoint modules',
  whenToUse: 'PRD-to-reviewed-code for a feature sized to one repo',
  phases: [
    { title: 'Decompose', detail: 'prd-decompose sub-workflow -> suggested backlog' },
    { title: 'Plan modules', detail: 'propose the smallest path and disjoint ownership' },
    { title: 'Implement', detail: 'approved foundations first, then parallel module builders' },
    { title: 'Review', detail: 'deep-code-review: per module (default), one final, or none' },
    { title: 'Stabilize', detail: 'repair within contract, verify globally, measure size' },
  ],
}

const TEXT = { type: 'string', minLength: 1 }
const TEXTS = { type: 'array', items: TEXT }
const SHA = { ...TEXT, description: 'full Git commit SHA' }
const SIZE_KEYS = ['application', 'test', 'generated']
const ESTIMATE = { type: 'object', required: [...SIZE_KEYS],
  properties: Object.fromEntries(SIZE_KEYS.map(k => [k, { type: 'integer', minimum: 0 }])) }
const DECISIONS = { type: 'array', items: { type: 'object', required: ['summary', 'evidence', 'recommend', 'blocks'],
  properties: { summary: TEXT, evidence: TEXT, recommend: { enum: ['fix', 'decline', 'replan'] }, blocks: { type: 'boolean' } } } }
const PLAN_FIELDS = {
  baseSha: SHA, smallestPath: TEXT, reuses: TEXTS, newModulesOrState: TEXTS, exclusions: TEXTS, estimate: ESTIMATE,
  acceptanceCriteria: { type: 'array', minItems: 1, items: { type: 'object', required: ['requirement', 'specRef'], properties: { requirement: TEXT, specRef: TEXT } } },
  modules: { type: 'array', minItems: 1, items: { type: 'object', required: ['name', 'fileAreas', 'isFoundation', 'notes'],
    properties: { name: TEXT, fileAreas: { ...TEXTS, minItems: 1 }, isFoundation: { type: 'boolean' }, notes: TEXT } } },
  checks: TEXTS,
}
const PLAN_SCHEMA = { type: 'object', required: ['proposedPlan', 'decisionsNeeded'], properties: {
  proposedPlan: { type: 'object', required: Object.keys(PLAN_FIELDS).filter(k => k !== 'checks'), properties: PLAN_FIELDS }, decisionsNeeded: DECISIONS,
} }
const IMPL_SCHEMA = { type: 'object', required: ['status', 'summary', 'decisionsNeeded'], properties: {
  status: { enum: ['done', 'partial', 'blocked'] }, summary: TEXT, decisionsNeeded: DECISIONS,
} }
const VERIFY_SCHEMA = { type: 'object', required: ['passed', 'summary'], properties: { passed: { type: 'boolean' }, summary: TEXT, failures: TEXTS } }
const RECEIPT_SCHEMA = { type: 'object', required: ['head', 'diffHash', 'rawPathCount', 'rawAdded', 'paths', 'persistenceOrCoordination'], properties: {
  head: SHA, diffHash: { ...TEXT, description: 'Git hash of the measured patch' }, persistenceOrCoordination: TEXT,
  rawPathCount: { type: 'integer', minimum: 0 }, rawAdded: { type: 'integer', minimum: 0 },
  paths: { type: 'array', items: { type: 'object', required: ['path', 'kind', 'added'], properties: {
    path: TEXT, kind: { enum: [...SIZE_KEYS, 'binary', 'unclassified'] }, added: { type: 'integer', minimum: 0 },
  } } },
} }

const error = message => ({ status: 'error', error: `feature-factory: ${message}` })
const stage = args?.stage === undefined ? 'plan' : args.stage
const reviewMode = args?.review === undefined ? 'per-module' : args.review
if (!['plan', 'build'].includes(stage)) return error('args.stage must be "plan" or "build"')
if (!['per-module', 'final', 'none'].includes(reviewMode)) return error('args.review must be "per-module", "final" or "none"')
if (args?.sizeReceipt !== undefined && typeof args.sizeReceipt !== 'boolean') return error('args.sizeReceipt must be a boolean')
const text = v => typeof v === 'string' && !!v.trim()
const texts = v => Array.isArray(v) && v.every(text)
const object = v => v && typeof v === 'object' && !Array.isArray(v)
const sha = v => typeof v === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v)
const normalize = path => path.replace(/^\.\//, '').replace(/\/$/, '')
const validArea = path => text(path) && normalize(path).split('/').every(s => s && s !== '.' && s !== '..' && !/[*?\[\]\\]/.test(s))
const inArea = (path, area) => path === area || path.startsWith(area + '/')
const owns = (row, path) => validArea(path) && row.fileAreas.some(area => inArea(normalize(path), normalize(area)))
const criteria = plan => (plan.acceptanceCriteria || []).map(c => c.requirement)
const checkPlan = plan => {
  if (!object(plan) || !Array.isArray(plan.modules) || !plan.modules.length ||
    !plan.modules.every(m => object(m) && text(m.name) && texts(m.fileAreas) && m.fileAreas.length && m.fileAreas.every(validArea) &&
      (m.isFoundation === undefined || typeof m.isFoundation === 'boolean') && (m.notes === undefined || text(m.notes)))) return 'malformed ownership rows'
  if ((plan.acceptanceCriteria !== undefined && (!Array.isArray(plan.acceptanceCriteria) || !plan.acceptanceCriteria.every(c => object(c) && text(c.requirement) && text(c.specRef)))) ||
    (plan.checks !== undefined && !texts(plan.checks)) ||
    (!plan.checks?.length && (!criteria(plan).length || Object.keys(PLAN_FIELDS).some(k => k !== 'checks' && plan[k] === undefined))) ||
    (plan.baseSha !== undefined && !sha(plan.baseSha)) || (plan.smallestPath !== undefined && !text(plan.smallestPath)) ||
    ['reuses', 'newModulesOrState', 'exclusions'].some(k => plan[k] !== undefined && !texts(plan[k])) ||
    (plan.estimate !== undefined && (!object(plan.estimate) || SIZE_KEYS.some(k => !Number.isSafeInteger(plan.estimate[k]) || plan.estimate[k] < 0)))) return 'malformed contract or missing acceptance criteria/checks'
  if (plan.modules.some((row, i) => plan.modules.slice(0, i).some(other => row.name === other.name ||
    row.fileAreas.map(normalize).some(a => other.fileAreas.map(normalize).some(b => inArea(a, b) || inArea(b, a)))))) return 'ownership rows overlap or have duplicate names'
  return null
}
const dedupe = requests => [...new Map(requests.map(({ summary, evidence, recommend, blocks }) =>
  [JSON.stringify([summary, evidence, recommend, blocks]), { summary, evidence, recommend, blocks }])).values()]

if (stage === 'plan') {
  if (!text(args?.prd)) return error('args.prd is required for planning')
  phase('Decompose')
  const backlog = await workflow('prd-decompose', { prd: args.prd, ...(args.codebase !== undefined ? { codebase: args.codebase } : {}) })
  phase('Plan modules')
  const proposal = await agent(
    `Read-only: do not write any files, stage, commit or change the checkout. Read the spec ${JSON.stringify(args.prd)} and the code.
     Run git rev-parse HEAD for baseSha. Propose the smallest working path, what it reuses, new modules or state and why,
     deliberate exclusions and what happens instead, acceptance criteria with spec references and estimated added application,
     test and generated lines. Use at most ${args.maxModules || 4} disjoint ownership rows with explicit repo-relative fileAreas
     (literal files or directories). Put prerequisites in foundations, in dependency order; flag work omitted by this cap in exclusions.
     Backlog tickets are suggestions, not requirements: ${JSON.stringify(backlog)}.
     Return unsettled questions in decisionsNeeded with exact file:line or check receipt and concrete outcome.`,
    { label: 'plan', agentType: 'reader', effort: 'high', schema: PLAN_SCHEMA },
  )
  if (!proposal) return error('no proposed plan returned')
  const invalid = checkPlan(proposal.proposedPlan)
  if (invalid) return error(`proposedPlan: ${invalid}`)
  return { status: 'needs_plan_decision', proposedPlan: proposal.proposedPlan, decisionsNeeded: dedupe(proposal.decisionsNeeded) }
}

const plan = args.approvedPlan
const invalid = checkPlan(plan)
if (invalid) return error(`args.approvedPlan: ${invalid}`)
const contract = JSON.stringify(plan)
const guard = `The lead-approved plan is the contract: ${contract}.
   If it leaves a decision open or a change would add unnecessary scope or complexity, build only the simplest approved version
   and return decisionsNeeded with exact file:line or check receipt and the concrete outcome. Do not reinterpret the plan or widen it.`
const measure = args.sizeReceipt !== false
phase('Implement')
const base = plan.baseSha || (measure ? (await agent('Read-only: run git rev-parse HEAD and return its SHA as head.',
  { label: 'base', agentType: 'reader', schema: { type: 'object', required: ['head'], properties: { head: SHA } } }))?.head : null)
const baseSha = sha(base) ? base : null
const buildModule = module => agent(
  `Implement only the approved "${module.name}" row and its applicable acceptance criteria/checks.
   You own ONLY these file areas: ${module.fileAreas.join(', ')}. Do not touch other files or commit.
   ${module.notes || ''}
   ${guard}
   Run narrow checks; return status, summary, and decisionsNeeded (empty if none).`,
  { label: `build:${module.name}`, phase: 'Implement', schema: IMPL_SCHEMA },
).then(impl => ({ module, impl }))
const built = []
// sequential: approved foundation rows run in dependency order.
for (const row of plan.modules.filter(m => m.isFoundation)) built.push(await buildModule(row))
if (!budget.total || budget.remaining() >= 80_000) {
  built.push(...(await parallel(plan.modules.filter(m => !m.isFoundation).map(m => () => buildModule(m)))).filter(Boolean))
} else log('Budget low after foundations — deferring remaining modules')
const implemented = built.filter(b => b.impl && b.impl.status !== 'blocked')
const decisions = built.flatMap(b => b.impl?.decisionsNeeded || [])

phase('Review')
const review = rows => workflow('deep-code-review', {
  target: `the candidate changes (include non-ignored untracked files) under these paths only: ${rows.flatMap(b => b.module.fileAreas).join(', ')}${baseSha ? `, relative to ${baseSha}` : ''}`,
  contract: plan,
})
const reviews = reviewMode === 'per-module' ? await parallel(implemented.map(b => async () => ({ rows: [b], result: await review([b]) })))
  : reviewMode === 'final' && implemented.length ? [{ rows: implemented, result: await review(implemented) }] : []
const authorized = [...criteria(plan), ...(plan.checks || []), plan.smallestPath, ...(plan.exclusions || []),
  ...(plan.reuses || []), ...(plan.newModulesOrState || []), ...plan.modules.map(m => m.notes)].filter(text)
const fixes = new Map(), unresolvedFindings = []
const findingEvidence = f => `${f.verdict.receipt?.trim() || `${f.file}:${f.line}`} — ${f.failureScenario}`
const reviewGaps = []
for (const entry of reviews) {
  const result = entry?.result
  const reason = !object(result) ? 'Review result is not an object.'
    : 'error' in result ? (text(result.error) ? result.error : 'Review returned an error.')
    : !Array.isArray(result.confirmed) ? 'Review result has no confirmed findings array.'
    : 'unresolved' in result && !Array.isArray(result.unresolved) ? 'Review result has an invalid unresolved findings array.' : null
  if (reason) { reviewGaps.push(reason); continue }
  if (result.unresolved) unresolvedFindings.push(...result.unresolved)
  if (result.reviewIncomplete === true) reviewGaps.push(text(result.report) ? result.report : 'Review reported incomplete coverage.')
  for (const finding of result.confirmed) {
    const v = finding?.verdict
    if (!object(v) || v.refuted !== false || typeof v.reasoning !== 'string' || typeof v.inContract !== 'boolean' ||
        !['fix', 'decline', 'replan'].includes(v.recommend) || (v.requirement !== undefined && typeof v.requirement !== 'string') ||
        (v.fixPaths !== undefined && (!Array.isArray(v.fixPaths) || !v.fixPaths.every(p => typeof p === 'string'))) ||
        (v.receipt !== undefined && typeof v.receipt !== 'string') ||
        (v.adjustedSeverity !== undefined && !['critical', 'high', 'medium', 'low'].includes(v.adjustedSeverity))) {
      unresolvedFindings.push(finding)
      continue
    }
    const owner = entry.rows.find(b => owns(b.module, finding.file))?.module
    if (owner && v.inContract && v.recommend === 'fix' && authorized.includes(v.requirement) &&
        v.fixPaths?.length && v.fixPaths.every(p => owns(owner, p))) {
      fixes.set(owner, [...(fixes.get(owner) || []), finding])
    } else {
      decisions.push({ summary: finding.title,
        evidence: findingEvidence(finding),
        recommend: v.recommend === 'fix' && (!owner || v.inContract) ? 'replan' : v.recommend, blocks: v.inContract })
    }
  }
}

phase('Stabilize')
const repairJobs = [...fixes]
const repairs = await parallel(repairJobs.map(([owner, findings]) => () => agent(
  `Repair only these verified violations in ${owner.name}: ${JSON.stringify(findings)}.
   Make the smallest fix within ${owner.fileAreas.join(', ')} without committing. ${guard}
   Run narrow checks; return status, summary, and decisionsNeeded (empty if none).`,
  { label: `repair:${owner.name}`, phase: 'Stabilize', schema: IMPL_SCHEMA },
)))
repairs.forEach((repair, i) => {
  decisions.push(...(repair?.decisionsNeeded || []))
  if (repair?.status === 'done') return
  const reason = repair ? `repair ${repair.status}: ${repair.summary}` : 'repair unavailable'
  for (const finding of repairJobs[i][1]) {
    decisions.push({ summary: finding.title, evidence: `${findingEvidence(finding)}; ${reason}`, recommend: 'fix', blocks: true })
  }
})
const hasBudget = () => !budget.total || budget.remaining() > 0
const verification = hasBudget() ? await agent(
  `Verification only; do not fix anything. Run the approved acceptance checks and the repository build/typecheck and test suite.
   Assess the exact lead-approved contract: ${contract}. Report pass/fail with concrete evidence and failures by root cause.`,
  { label: 'verify', phase: 'Stabilize', agentType: 'verifier', schema: VERIFY_SCHEMA },
) : null

let sizeReceipt
if (measure) {
  const receipt = baseSha && hasBudget() ? await agent(
    `Read-only size measurement. Run git rev-parse HEAD, then git diff --numstat --no-renames -z ${baseSha} -- to include
     committed, staged and unstaged changes relative to the base. List untracked non-ignored paths with git ls-files
     --others --exclude-standard -z and count them using git diff --no-index --numstat -z -- /dev/null <path>.
     Before classification, report rawPathCount (all numstat rows) and rawAdded (total numstat additions, binaries count as zero).
     Report numstat additions by path: binary (-/-, added 0), or classify by repository conventions (generated, then test,
     then application, else unclassified). Hash the corresponding binary patch including untracked files with git hash-object
     --stdin for diffHash. Report any new persistence or coordination, or 'none'. Do not invent unavailable measurements.`,
    { label: 'size-receipt', phase: 'Stabilize', agentType: 'reader', schema: RECEIPT_SCHEMA },
  ) : null
  const measured = sha(receipt?.head) && sha(receipt?.diffHash) ? receipt : null
  const totals = measured && Object.fromEntries(SIZE_KEYS.map(k => [k, measured.paths.filter(p => p.kind === k).reduce((n, p) => n + p.added, 0)]))
  const rowsReconciled = measured && new Set(measured.paths.map(p => p.path)).size === measured.paths.length &&
    measured.paths.length === measured.rawPathCount
  const added = rowsReconciled && measured.paths.every(p => SIZE_KEYS.includes(p.kind) || p.added === 0) &&
    Object.values(totals).reduce((sum, n) => sum + n, 0) === measured.rawAdded ? totals : null
  sizeReceipt = { baseSha, candidate: measured ? { head: measured.head, diffHash: measured.diffHash } : null,
    added: added || null, estimate: plan.estimate || null,
    delta: added && plan.estimate ? Object.fromEntries(SIZE_KEYS.map(k => [k, added[k] - plan.estimate[k]])) : null,
    unclassifiedPaths: rowsReconciled ? measured.paths.filter(p => p.kind === 'unclassified').map(p => p.path) : null,
    binaryPaths: rowsReconciled ? measured.paths.filter(p => p.kind === 'binary').map(p => p.path) : null,
    persistenceOrCoordination: measured?.persistenceOrCoordination || null }
}
const decisionsNeeded = dedupe(decisions)
const pending = plan.modules.filter(m => !built.some(b => b.module === m)).map(m => m.name)
const verified = verification?.passed === true
const incompleteReview = reviewGaps.length > 0 || unresolvedFindings.length > 0
return {
  status: !verified || pending.length || built.some(b => b.impl?.status !== 'done') || repairs.some(r => r?.status !== 'done') ||
    incompleteReview || decisionsNeeded.some(d => d.blocks) ? 'partial' : 'complete',
  review: reviewMode,
  modules: built.map(({ module, impl }) => ({ name: module.name, status: impl?.status || 'error', summary: impl?.summary || null })),
  deferred: pending,
  verification: verification?.summary || 'verifier unavailable', verified,
  unresolvedFindings, reviewIncomplete: incompleteReview, decisionsNeeded,
  ...(reviewGaps.length ? { reviewIncompleteReason: reviewGaps.join(' ') } : {}),
  ...(measure ? { sizeReceipt } : {}),
}
