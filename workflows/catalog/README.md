# Built-in workflow catalog

These 26 scripts are copies from [hesreallyhim/ultracode-workflows](https://github.com/hesreallyhim/ultracode-workflows), Copyright (c) 2026 Really Him, distributed under the [MIT license](LICENSE). All are unmodified except `feature-factory.js`, which adds an optional `review` argument (`"per-module"` default, `"final"` or `"none"`) documented in its header.

They are shipped as saved workflows and matching slash commands. Project and personal workflows of the same name take precedence. Use `ultracode_workflow` actions `list`, `explain` and `export` to discover, inspect or fork a script into the invoking project’s `.opencode/workflows`. Exported copies are independent and no longer track package updates.

Scripts are inert orchestration source, not importable JavaScript modules. They run through the Ultracode harness, with nullable agent results and structured arguments. The lead resolves their checkpoint decisions within the original user authorization; only credentials/secrets, unauthorized external or irreversible effects, or irreconcilable spec contradictions require user questions. See the packaged ultracode skill and its pattern reference before adapting scripts.
