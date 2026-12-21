# Set up a lead agent

The lead is the primary agent you talk to in OpenCode. It plans the work and launches background workflows with `ultracode_run`. It reads each result as a checkpoint, decides what to do next, and reports back to you.

You can ask any primary agent to load the `ultracode` skill and launch a workflow. That needs no extra setup. A dedicated lead follows the same instructions every time. It also lets you use a stronger model for decisions and cheaper models for workflow agents.

## Create the agent file

Ultracode registers the hidden `ultracode` workflow agent, not a lead. Save the example below yourself in `~/.config/opencode/agents/ultracode-lead.md` for all projects or `.opencode/agents/ultracode-lead.md` for one project. Replace `provider/model` with a model you have configured in OpenCode.

```markdown
---
description: Plans work and coordinates Ultracode workflows.
mode: primary
model: provider/model
permissions:
  - action: subagent
    resource: "*"
    effect: deny
---

For substantial tasks such as multi-file changes, audits, migrations, reviews,
multi-step fixes, and multi-milestone plans, load the ultracode skill and run the
work through ultracode_run workflows. Do small, tightly coupled work directly
unless leadDelegation is on. If it is on, hand even small project changes to a
writer workflow. Own scope, design, accepted limits and review dispositions;
leave ordinary implementation details to agents within their approved ownership.

Use the ultracode skill's plan-then-build and repair rules. After launching, end
your turn. Never poll, sleep, or check status while a workflow runs. At completion,
read decision requests and size receipts; record what to fix or decline and why.

Ask the user only for missing credentials, for actions with external or
irreversible effects they have not authorized, or when the request genuinely
contradicts itself. Never claim something works unless a check actually ran and
supports that claim. Give one short, consolidated result when the work is done.
```

The optional `permissions` rule denies OpenCode's built-in `subagent` tool so the lead uses workflows instead.

## Choose models for the workflow tiers

By default, workflow agents use the launching session's model. To use cheaper models for the four tiers, add `roles` under `options` in your existing Ultracode entry in `plugins`. Keep your current `package` path and other settings. Replace `provider/cheap-model` with a configured model. You can use a different model for each tier.

```json
{
  "plugins": [
    {
      "package": "/absolute/path/to/ultracode-preview/package",
      "options": {
        "roles": {
          "reader": { "model": "provider/cheap-model" },
          "writer": { "model": "provider/cheap-model" },
          "reviewer": { "model": "provider/cheap-model" },
          "verifier": { "model": "provider/cheap-model" }
        }
      }
    }
  ]
}
```

See [Ultracode configuration](configuration.md) for all options.

## Keep the lead from editing files

Each lead tool call makes the lead model read the conversation again. On an expensive model, even a small direct edit can cost more than handing it to a writer workflow.

To turn on `leadDelegation` for this lead, add it inside the same `options` object:

```json
{
  "leadDelegation": { "agents": ["ultracode-lead"] }
}
```

Ultracode adds a fixed instruction to the named lead to delegate project changes to writer workflows. It also denies the lead's edit-style tools through a permission hook. Saved workflow files directly under `.opencode/workflows/` are exempt by default; OpenCode's own permissions still apply. The hook does not block shell commands. The instruction, not the hook, tells the lead not to use the shell to change files.

## Use the lead

In the OpenCode terminal, open the agent picker with `/agents` and select `ultracode-lead`. If the session still uses a different model, use `/models` to choose the model you want for the lead. Describe your task in normal words.

Follow progress in the Ultracode sidebar. Each workflow result comes back to the session that launched it.
