# Usage

Ask the lead to load the `ultracode` skill and launch a background workflow. To use a dedicated lead, [set up a lead agent](lead-agent.md). `ultracode_run` accepts source, scriptPath or a saved workflow name, structured args, budget, title and resumeFromRunId. Runs use the invoking session directory.

Launches return at once and the run continues in the background. Each run appears as one subagent session of the launching session, titled with the workflow name, and its agents appear under it. When it finishes, its consolidated result is reported to the launching session once, as that subagent's result, which starts the lead's next turn; the lead ends its turn instead of polling, sleeping or checking status. Agents settling during the run do not wake the lead. With several runs, each completion arrives separately. Interrupting a run's session stops that workflow.

Use the sidebar for progress and pause/resume/stop. Use `ultracode_control` for run listing, status and inspection. No `/uc` command or session mode is registered; saved-workflow commands and `/wf-list`, `/wf-explain`, `/wf-export` remain available.

For multi-milestone work the lead runs roadmap-plan, then each milestone on its own branch through the unmodified feature-factory workflow, validates and commits locally. Independent milestones run in parallel in linked worktrees; a milestone that depends on several starts from a local merge of their branches. Fix workflows bound their own loops; the lead relaunches targeted fixes only while they make progress, then commits unstable and continues.
