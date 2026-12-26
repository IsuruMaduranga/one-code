# Configure One Code

[← One Code user guide](README.md)

Use this page to find the right settings file, learn what One Code stores
and where, change the terminal appearance, and set up language-server
diagnostics. Provider keys are covered in
[Providers and models](providers-and-models.md); permission rules in
[Permissions, modes, and auto mode](permissions-modes-and-auto-mode.md).

## Where settings live

Three kinds of files are involved: pi's own settings (terminal, theme,
default model), One Code's settings, and Claude Code's settings, which One
Code reads but never writes.

| What you want to change | File |
|---|---|
| Theme, full-screen mode, and other pi settings, in the `onecode` app | `~/.onecode/agent/settings.json` |
| The same, on your own pi installation | `~/.pi/agent/settings.json` |
| One Code's user-wide settings: subagent model, auto-mode configuration, global allow rules, web-search keys, disabled MCP servers | `~/.onecode/settings.json` |
| One Code's per-repository settings: allow rules and disabled MCP servers for one repository | `~/.onecode/projects/<slug>/settings.json` |
| Claude Code user configuration that One Code reads | `~/.claude/settings.json` |
| Claude Code project configuration that One Code reads | `.claude/settings.json`, `.claude/settings.local.json` |

In independent mode One Code doesn't read either Claude Code file; Claude
Code's settings keys, such as `permissions`, `hooks` and `env`, go in One
Code's two files instead.

The per-repository slug is derived from the repository root, so worktrees
and subdirectories of one repository share one file.

Commands such as `/config`, `/allow`, `/subagent`, `/auto-mode model`, and
the `/mcp` panel write to One Code's files. Both One Code files are written
atomically; a malformed file is reported rather than overwritten.

### The /config panel

`/config` opens One Code's settings panel. Move with the arrow keys, press
Enter or Space to change the selected row, and press Esc to close. Each
change is saved to `~/.onecode/settings.json` the moment you make it.

| Row | What it controls | Takes effect |
|---|---|---|
| Session recap | The "while you were away" recap. | Next start |
| Session titles | The automatic session title. | Next start |
| Turn duration | The timing line after each turn. | Next start |
| Status line | One Code's status line; off brings back pi's footer. | Next start |
| Desktop notifications | Notifications when a prompt waits for you or a turn finishes while you're away. | Next start |
| Compact idle sessions | Compacting an idle session before its prompt cache expires. | Next start |
| Peer messaging | Messages between this session and the other sessions running on this machine. See [Peer messaging](peer-messaging.md). | Next start |
| Web fetch agent | On frontier and workhorse models, web pages are read through the `web-fetch` agent instead of the `web_fetch` tool. See [Subagents and workflows](subagents-and-workflows.md#read-web-pages). | Next start |
| Suggest newer models | The tip when a newer or cheaper model of the same line exists. | Next session |
| Workflow size | How many agents a workflow should start (`small`, `medium`, `large`, `unrestricted`). Shown when workflows are on. | Next session |
| External CLAUDE.md includes | Whether this project's instruction files may import files from outside it. Shown when the project has such imports; turning it on asks first. See [External instruction imports](sessions-and-context.md#external-instruction-imports). | Future instruction loads |

The feature rows write a `featuresOff` list, the lasting form of
`ONECODE_FEATURES_OFF`. You can edit it by hand too:

```json
{ "featuresOff": ["recap", "turn-duration"] }
```

It takes the same feature ids as the variable. An id it can't turn off (a
feature that guards tool calls, such as `hooks`, or a name that isn't a
feature) is skipped, and One Code warns about it when a session starts.
When both turn features off, both lists apply.

### Relocating directories

| Variable | Moves |
|---|---|
| `ONECODE_STATE_DIR` | One Code's state (default `~/.onecode`). |
| `ONECODE_AGENT_DIR` | pi's agent directory under the bundled app (default `~/.onecode/agent`). |
| `PI_CODING_AGENT_DIR` | pi's agent directory on your own pi. The bundled app ignores it, so it never touches your own pi's settings. |
| `CLAUDE_CONFIG_DIR` | Where Claude Code's user configuration is read from (default `~/.claude`). |

Setting one doesn't move the others. Commands the bundled app runs for you
(the `bash` tool, `!` commands, hooks, MCP servers, and language servers)
get your own `PI_CODING_AGENT_DIR` back, so a `pi` started from inside a
session is your own pi, not the app.

## What is stored under ~/.onecode

| Path | Contents |
|---|---|
| `settings.json` | User-wide One Code settings. |
| `projects/<slug>/settings.json` | Per-repository settings. |
| `projects/<slug>/memory/` | Per-repository memory, in independent mode. |
| `agents/`, `commands/`, `workflows/` | Your agents, slash commands and saved workflows, in independent mode. |
| `agent/` | pi's own state under the bundled app: credentials, model catalog, sessions, pi's settings, and One Code's plugin directory (`agent/plugins/`). |
| `plans/<name>.md` | Plan files from plan mode. |
| `artifacts/` | Pages published with the `artifact` tool: `index.html` is the gallery; each `<id>/` holds the current page, its details, and `versions/` with every earlier version. |
| `hooks/project-approvals.json` | Which projects' hooks you approved. |
| `mcp/project-approvals.json` | Which projects' MCP servers you approved. |
| `permissions/project-allow-approvals.json` | Which projects' allow rules you trusted. |
| `mcp-auth/<server>-<hash>.json` | OAuth tokens for MCP servers, one file per server name, URL and headers, owner-readable only. |
| `cache/model-catalog/` | The daily copy of the models.dev, OpenRouter and Hugging Face catalogs behind the model tiers. |
| `hooks/hooks-decisions.jsonl` | One Code appends hook decisions to this log when you set `ONECODE_HOOKS_DEBUG=2`. |

The bundled app also keeps a timestamp of its last update check at
`agent/last-update-check`.

## Settings reference

Keys in `~/.onecode/settings.json`. Keys marked "per repository" may also
appear in `projects/<slug>/settings.json`.

| Key | Type | Set by | Effect |
|---|---|---|---|
| `subagentModel` | string | `/subagent` | Default model for subagents and workflow agents: `provider/model-id`, a short alias, `inherit`, or `auto`. |
| `preferredNotifChannel` | string | By hand | How a desktop notification reaches you: `auto` (the default: iTerm2, kitty or Ghostty, picked from the terminal), `iterm2`, `iterm2_with_bell`, `kitty`, `ghostty`, `terminal_bell`, or `notifications_disabled`. See [Desktop notifications](terminal-interface.md#desktop-notifications). |
| `suggestNewerModels` | boolean | By hand | Suggest a newer model in the same line at a similar or lower price. Defaults to `true`; `false` turns off notices and the `/doctor` suggestion. |
| `modelTiers` | object | By hand (user settings only) | Set a model's tier to `frontier`, `workhorse`, `cheap`, or `tiny`. One Code checks `provider/model-id` first, then the exact model ID, including any slashes. See [Prompting adapts to the model](providers-and-models.md#prompting-adapts-to-the-model). |
| `refreshModelCatalog` | boolean | By hand | `false` stops the daily refresh of the model catalogs behind the tiers; the copy on disk stays in use. Defaults to `true`. |
| `permissions.allow` | string array | `/allow` (per repository) or `/allow … global` | Allow rules in Claude Code's format. |
| `autoMode.environment` | string array | `/auto-mode setup` | Describes your environment to the classifier. |
| `autoMode.hard_deny`, `autoMode.soft_deny`, `autoMode.allow` | string array | `/auto-mode setup` | Extra classifier rules, appended to the built-ins. |
| `autoMode.classifyAllShell` | boolean | By hand | Send every shell command to the classifier. |
| `autoMode.classifierModel` | string | `/auto-mode model` | The classifier model, `provider/model-id`, instead of the automatic pick. Read from this file and managed settings only, never from `~/.claude` or a project. |
| `autoMode.logDecisions` | boolean | By hand | Log every gate decision next to the session files. |
| `webSearch.apiKeys.brave`, `webSearch.apiKeys.tavily` | string | By hand | Search keys when the environment variables are not set. |
| `webSearch.order` | string array | By hand | Order of the fallback search backends: `brave`, `tavily`, `exa-free`. |
| `disabledMcpServers` | string array | `/mcp` (user or per repository) | MCP servers kept disabled. |
| `artifacts.autoOpen` | boolean | By hand | `false` stops the browser opening when the model publishes a new artifact. Defaults to `true`. |
| `enableWorkflows` | boolean | By hand (user or per repository) | `false` turns the `workflow` tool off. Defaults to `true`. |
| `disableWorkflows` | boolean | By hand (user or per repository) | `true` turns the `workflow` tool off, whatever `enableWorkflows` says. |
| `workflowSizeGuideline` | string | By hand (user or per repository) | How big the model keeps a workflow: `small` (under 5 agents), `medium` (under 10, the default), `large` (under 50) or `unrestricted`. A guideline, not a limit. |
| `configMode` | string | `/memory` | `claude-compatible` (the default) or `independent`. Applies from the next start. See [Run One Code on its own setup](bring-your-claude-code-setup.md#run-one-code-on-its-own-setup). |

`subagentModelSetFor` and `autoMode.classifierModelSetFor` are stamped
alongside the subagent and classifier choices to record the provider each
was made on; leave them alone.

The main model chosen with `/model` is saved in pi's own settings file as
`defaultProvider` and `defaultModel`, not in One Code's.

## Full-screen mode and themes

The bundled app starts in full-screen mode with quiet startup and the
theme pair `onecode-light/onecode`: pi picks `onecode-light` on a light
terminal background and `onecode` on a dark one, and follows the terminal
when it changes. The app sets these on first run in pi's settings and
never overrides a value you change later, so an install from before the
pair keeps its single theme until you set `"theme": "onecode-light/onecode"`
yourself. A terminal that reports neither its background nor whether it is
light or dark gets `onecode`.

On your own pi, 1.0 and later start in full-screen mode. On an older pi,
to use full-screen mode for one session:

```bash
pi --tui-mode fullscreen
```

To keep the terminal's normal screen and scrollback instead, use
`--tui-mode regular`, or set `"tuiMode": "regular"` in pi's settings.

For a persistent setting, merge these keys into pi's settings file (the
first two rows of the table under [Where settings live](#where-settings-live)),
preserving its other keys such as `packages`. On pi 1.0 and later you can
leave out `tuiMode`, since full-screen is already the default:

```json
{
  "tuiMode": "fullscreen",
  "theme": "onecode-light/onecode",
  "quietStartup": true
}
```

Use `"theme": "onecode"` or `"theme": "onecode-light"` to keep one theme
whatever the terminal's background. Full-screen mode uses
the terminal's alternate screen and restores your terminal on exit.

One Code also works with other pi extensions, themes, and settings; see pi's
own documentation for those.

## Main and subagent models

Connect providers with `/login` and choose the main model with `/model`.
Set the subagent default with `/subagent`, or apply a preset with
`/doctor preset <economical|balanced|quality>`. See
[Providers and models](providers-and-models.md) and
[Choose the subagent model](subagents-and-workflows.md#choose-the-subagent-model).

If you pick a model that has a newer version in the same line, say Qwen 3.6
27B when Qwen 3.8 27B exists, One Code tells you when the session starts or
when you switch models. It only suggests a model you can use with your
credentials, released later, and priced at most 10% higher (blending three
input tokens to one output token, since coding work is input-heavy).

The notice shows once per session and model, with the `/model` command to
switch. It never switches for you and never enters the conversation, and
`/doctor` reports the same suggestion. Print and JSON runs don't show it. To
turn it off, add `"suggestNewerModels": false` to `~/.onecode/settings.json`.

## Permission settings

`/permissions` opens the permissions panel, `/allow` adds a rule, and
`/auto-mode setup` configures the classifier. **ctrl+q** (**alt+m** on Windows and WSL) cycles modes. To
start a session in a given mode:

```bash
onecode --permission-mode plan
```

Set `permissions.defaultMode` in `~/.claude/settings.json` for
Claude-compatible mode or `~/.onecode/settings.json` for independent mode. See
[Choose the starting mode](permissions-modes-and-auto-mode.md#choose-the-starting-mode).

## Language-server diagnostics

One Code reports language-server diagnostics to the model after edits. Install
the server for your language on the `PATH` you use to launch One Code.

TypeScript, JavaScript, TSX, and JSX share one built-in server per project
root. Before checking an edit or write, that server refreshes other open
files whose size or modification time changed on disk.

| Language | Server | Install |
|---|---|---|
| TypeScript, JavaScript | `typescript-language-server` | `npm install -g typescript-language-server`, plus `npm install -D typescript@5` in the project (the server reads the project's TypeScript and never a global one; TypeScript 7 no longer ships the `tsserver.js` it needs) |
| Python | `pyright-langserver` | `npm install -g pyright` |
| Go | `gopls` | `go install golang.org/x/tools/gopls@latest` |
| Rust | `rust-analyzer` | `rustup component add rust-analyzer` |
| Java | `jdtls` | `brew install jdtls` |

A server is started for a language the first time the model touches one of
its files, from the nearest directory that has a project marker such as
`package.json`, `pyproject.toml`, `go.mod`, `Cargo.toml`, or `pom.xml`. A
server that crashes is restarted twice, then disabled for the session.

`rust-analyzer` and `jdtls` run the project's own build code, so they start
only in a project you trust. One Code asks the first time and remembers the
answer in `~/.onecode/lsp/trusted-projects.json`; `/lsp trust` allows the
current project ahead of time. With the command sandbox on,
`typescript-language-server` asks too, because it runs the project's own
TypeScript. In a run with no terminal interface these servers stay off until
the project is trusted. A server a plugin configures never asks.

If the project's TypeScript installation lacks `lib/tsserver.js`
(TypeScript 7's native compiler), the server can't start; One Code
reports this. Install a TypeScript 5.x development dependency in that
project.

Plugins can add servers through a `.lsp.json` file. A plugin's server takes
precedence over the built-in table for the file extensions it claims.

Run `/lsp` to see each server's status and diagnostic count, start
failures, and plugin configuration problems. `/doctor report` lists the
servers your project needs and whether they're installed.

## Environment variables

Every toggle is listed in the
[environment-variable reference](reference.md#environment-variables).
