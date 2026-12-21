# Usage

Ask the lead to load the `ultracode` skill and launch a background workflow. To use a dedicated lead, [set up a lead agent](lead-agent.md). `ultracode_run` accepts source, scriptPath or a saved workflow name, structured args, budget, title and resumeFromRunId. Runs use the invoking session directory.

Launches return at once and the run continues in the background. Each run appears as one subagent session of the launching session, titled with the workflow name, and its agents appear under it. When it finishes, its consolidated result is reported to the launching session once, as that subagent's result, which starts the lead's next turn; the lead ends its turn instead of polling, sleeping or checking status. Agents settling during the run do not wake the lead. With several runs, each completion arrives separately. Interrupting a run's session stops that workflow.

Use the sidebar for progress and pause/resume/stop. Use `ultracode_control` for run listing, status and inspection. No `/uc` command or session mode is registered; saved-workflow commands and `/wf-list`, `/wf-explain`, `/wf-export` remain available.

For non-routine work, the lead runs [a read-only plan, then a separate approved build](workflows.md#plan-then-build). Routine work uses a short charter instead. For [multi-milestone work](workflows.md#multi-milestone-implementation), the lead leaves planning unbound and binds builds to milestones; only final acceptance verifies them.
