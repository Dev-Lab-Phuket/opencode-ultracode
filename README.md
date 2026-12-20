# Ultracode for OpenCode

Ultracode lets your OpenCode agent run multi-agent workflows in the background. Ask it to investigate several parts of a codebase in parallel, coordinate a larger change, or work through a spec one verified milestone at a time. You can keep using OpenCode while the workflow runs; the result comes back to the session that launched it.

**Ultracode runs only on macOS on Apple Silicon.** Linux and Windows are not supported. This is a preview. Its behaviour and options may change.

## Install

You need [OpenCode](https://opencode.ai/docs/) `>=2.3.0 <3.0.0`, [Bun](https://bun.sh/) 1.4.3 or newer, Git, and Apple Clang 21 or newer (from Xcode or the Command Line Tools). Configure a working model in OpenCode first. No particular agent, provider, MCP server, or other plugin is required.

1. **Get the package.** Download the versioned `.tgz` from [GitHub Releases](https://github.com/Dev-Lab-Phuket/opencode-ultracode/releases), save it as `opencode-ultracode.tgz` and skip to step 2, or build from source:

   ```sh
   git clone https://github.com/Dev-Lab-Phuket/opencode-ultracode.git
   cd opencode-ultracode
   bun install --frozen-lockfile
   bun run build
   bun scripts/release.ts
   bun pm pack --filename opencode-ultracode.tgz
   ```

   See the [installation guide](docs/installation.md) for native runtime and package verification details.

2. **Unpack and verify.** Run these commands from the directory containing the package. If `dest` already points to an install, change it to a new directory. OpenCode loads the plugin from that path.

   ```sh
   dest="$HOME/.local/share/ultracode-preview"
   mkdir -p "$dest"
   tar -xzf opencode-ultracode.tgz -C "$dest"
   cd "$dest/package"
   cp vendor/dependencies.lock bun.lock
   bun install --frozen-lockfile
   bun run verify:install
   pwd
   ```

3. **Register in OpenCode.** Add this entry to the existing `plugins` array in your project's `opencode.json` (or `opencode.jsonc`), using the absolute path that `pwd` printed. For all projects, use your personal OpenCode config instead (normally `~/.config/opencode/opencode.json`). Keep your other settings and plugin entries. Don't commit a machine-specific path to a shared project.

   ```json
   {
     "plugins": [
       { "package": "/absolute/path/to/ultracode-preview/package" }
     ]
   }
   ```

   OpenCode loads the server plugin and its [terminal sidebar](https://opencode.ai/docs/cli/plugins) from the same entry; no duplicate entry in `cli.json` is needed. The plugin registers the `ultracode` skill on supported hosts, so you don't need to copy it. Open OpenCode in the project where you want to work. If it's already open and the plugin hasn't appeared, use `/reload` when no important workflows are running.

## Run your first workflow

1. In the OpenCode terminal UI, type **`/wf-list`** to check that the workflow catalog is available. This lists workflows rather than launching one.
2. Paste this into a normal OpenCode chat. There is no special session mode or `/uc` command.

   > Load the ultracode skill and launch a background workflow. Have two agents inspect this repository in parallel: one map the main entry points, and the other find how tests are organized. Keep it read-only: don't edit files or run tests. Summarize both findings with file references.

3. Follow progress in the **Ultracode** sidebar or open **`/workflows`** in the terminal UI. Use the workflow controls to pause, resume, or stop it. When it finishes, the result is delivered to the chat that launched it. Stopping a workflow does not undo changes it already made.

## Go further

- **[Set up a lead agent.](docs/lead-agent.md)** Use a dedicated primary agent to coordinate your workflows.
- **Run a saved workflow.** Start with `/wf-list`, learn what a workflow does with `/wf-explain <name>`, or invoke its matching slash command. Use `/wf-export <name>` to copy a built-in before customizing it. See [saved workflows and examples](docs/workflows.md).
- **Work through a spec.** Ask the agent to use Ultracode to plan and implement a spec as a roadmap. Independent milestones can run in parallel in linked Git worktrees; dependent ones wait for verified prerequisites. Milestone commits are local; these workflows don't push. See [roadmaps](skills/ultracode/references/roadmaps.md).
- **Tune models and permissions.** By default, workflow agents use the initiating session's model. The reader, writer, reviewer and verifier tiers let you select models and restrict permissions per call. Native OpenCode permissions still apply. Workflow agents can use tools and change your workspace if the task and permissions allow it; start with a trusted workflow in a disposable project if you're experimenting. See [configuration](docs/configuration.md) and [security](docs/security.md).
- **Write your own workflow.** Scripts coordinate agents with primitives such as `parallel()` and `pipeline()`. The scripts don’t get direct filesystem or network access; agents use OpenCode tools. See the [script API](docs/script-api.md) and [contributor checks](docs/testing.md).
- **Inspect or control a run from chat.** Ask OpenCode for status or details; it can use `ultracode_control` to inspect, pause, resume, or stop runs and `ultracode_run` to launch them. See [usage](docs/usage.md) and [run controls](docs/controls.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, checks, and how to send a pull request.

## Security

See [SECURITY.md](SECURITY.md) to report a vulnerability privately.

## License

Ultracode is licensed under the [MIT License](LICENSE). See [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES) for bundled third-party code. The [workflow catalog](workflows/catalog/README.md) is MIT-licensed, copyright Really Him, and adapted from [ultracode-workflows](https://github.com/hesreallyhim/ultracode-workflows).
