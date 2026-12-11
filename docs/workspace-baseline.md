# Workspace execution

Runs use the invoking session directory unless `ultracode_run` names a `workspace`: a subdirectory of it or a linked Git worktree of the same repository. Retries keep the original workspace. No read-path copying, baseline capture or drift comparison is provided. Native permissions govern filesystem access. Per-agent `isolation: "worktree"` remains available; changed worktrees are retained and reported, and nothing is pushed.
