# Skills, plugins, and MCP

[← One Code user guide](README.md)

One Code runs Agent Skills, Claude Code plugins, and MCP servers from your
existing configuration. This page covers using each and the panels that
manage them.

## Skills

An Agent Skill is a packaged set of instructions for a kind of task. One
Code discovers skills from these places, in order of precedence:

1. `~/.claude/skills/` and `~/.agents/skills/`, your own skills for every
   project
2. `.claude/skills/` and `.agents/skills/` in the project
3. The bundled catalog

A skill of the same name earlier in the list wins, so your own copy of a
skill beats the one a repository ships. Skills from installed plugins keep
their plugin prefix, so they never clash with these.

The model calls a skill with the `skill` tool when a task matches its
description. You can also run one yourself by typing its name as a slash
command, as in Claude Code: `/simplify`, `/code-review`, or any skill from
`.claude/skills/`. Anything after the name is passed to the skill as
arguments. Plugin skills keep their plugin prefix and are run as
`/skill:<plugin>:<name>`. pi's `/skill:<name>` form works for every skill.
The `/` list shows each skill once, by its bare name; type `/skill:` to list
the `/skill:` forms.

A skill whose frontmatter sets `disable-model-invocation: true` runs only
when you type its command. As in Claude Code, the model doesn't see it in
the skills listing, and the `skill` tool refuses it.

A skill's slash command isn't created when the name is already taken by a
built-in command, a `.claude/commands/` template, or another skill.

### Manage skills

`/skills` opens the skills panel. Each skill has one of four states, which
control how the model sees it:

| State | Effect |
|---|---|
| On | The model sees the full description and can call the skill. |
| Name only | The model sees the name but not the description. |
| User only | You can run it as a command; the model does not see it. |
| Off | Not available to anyone. |

**↑** and **↓** move, **Enter** or **Space** cycle the state, **/**
searches, **t** sorts by name or state, **Esc** closes. Plugin skills are
managed from `/plugins` instead. States are saved under One Code's plugin
directory, never in the skill files.

### Bundled skills

Seven of Claude Code's built-in skills ship with One Code:

- `loop`: run a prompt on an interval, or let the model self-pace it. See
  [Scheduled wake-ups and loops](tasks-and-background-work.md#scheduled-wake-ups-and-loops).
- `simplify`: clean up recently changed code for clarity.
- `code-review`: review changes for correctness bugs. Put a level first
  (`/code-review high`) or let it follow your `/effort`.
- `security-review`: review changes for security issues.
- `fewer-permission-prompts`: scan your usage and propose an allowlist.
- `artifact-design`: the page rules the model follows before publishing an
  artifact. See [Artifacts](tools.md#artifacts).
- `workflow-authoring`: the script reference the model loads before it writes
  a workflow. See [Ultracode workflows](subagents-and-workflows.md#ultracode-workflows).

A skill of the same name in your user or project skills folder takes
precedence over the bundled one.

### Skills not bundled

The bundle omits the Claude Code skills that depend on services One Code
doesn't have:

| Group | Skills omitted |
|---|---|
| Hosted artifacts and design | `design`, `design-sync`, `dataviz`, `artifact-capabilities`, `artifact-diagramming`, and the dashboard, report, table, explainer, plan, and whiteboard publishers. |
| Claude Code configuration, account, and desktop workflows | `update-config`, `keybindings-help`, `claude-in-chrome`, `debug`, `usage`, `explain-usage`, `setup-cowork`, `schedule` cloud routines, `batch`, and `claude-code-guide`. |
| Run-skill generation | `run` and `run-skill-generator`. Use project-local run skills instead. |
| API reference | `claude-api`. |

One Code provides `/init` itself. Commit and pull-request
workflows are available through the `commit-commands` plugin.

You can add your own skills under `.claude/skills/`. A skill that requires a
service or tool still needs that service or tool configured.

## Custom commands

Markdown files in `.claude/commands/` (project) and `~/.claude/commands/`
(user) become slash commands with the file's name, as in Claude Code.
`$ARGUMENTS` is replaced with what you type after the command. Plugin
commands are namespaced as `/<plugin>:<command>`, and may run shell
snippets from their body; oversized output is written to a file rather than
truncated.

## Plugins

A plugin bundles agents, skills, commands, hooks, MCP servers, and
language-server configuration. One Code picks up plugins installed under
`~/.claude/plugins` and makes their contents available, each namespaced by
plugin so names never collide with yours. The `enabledPlugins` key in your
Claude Code settings is honored.

Run `/plugins` to open the marketplace panel. Its four tabs are:

- **Discover**: browse plugins from your marketplaces. Type to search,
  **Space** to install, **Enter** for details.
- **Installed**: see what is installed and turn plugins, or individual
  skills within them, on or off. It works like `/skills`: **Enter** or
  **Space** toggles the selected row, **v** opens its details, **e** and
  **d** set it on or off, **u** uninstalls, **f** marks a favorite, and
  **/** opens the search box (**Esc** leaves it). MCP servers have no
  toggle, so **Enter** opens their details.
- **Marketplaces**: the sources plugins come from. **a** adds one (a GitHub
  `owner/repo`, a git URL, or a local path), **u** refreshes, **d** removes.
- **Errors**: plugins that failed to load, and why.

**←** and **→** switch tabs; **Esc** closes.

Plugins you install through One Code go to One Code's own plugin directory
under its agent directory. Plugins Claude Code installed stay read-only;
turning one off writes to an overrides layer, never to `~/.claude`.
Installing or toggling a plugin takes effect for commands at once; its MCP
servers, agents, and hooks load on the next session, and the panel says so
when you close it.

Marketplace sources are git repositories and local paths. Version pinning,
npm or pip sources, and dependency resolution aren't implemented.

## MCP servers

The Model Context Protocol (MCP) lets external servers provide tools and
resources to the model. One Code reads server definitions from:

- `.mcp.json` files from the repository root down to your working directory.
  If two of these files define the same server name, the nearer file wins.
- `~/.claude.json` (the `mcpServers` key)
- `.claude/settings.local.json`
- Installed plugins
- The project's `.pi/mcp.json` and the `mcp.json` in pi's agent directory.
  The user file defaults to `~/.onecode/agent/mcp.json` in the bundled app
  and `~/.pi/agent/mcp.json` on your own pi.

One Code takes the place of pi's built-in MCP, so it reads pi's files too.
If a server has the same name in one of them and in a Claude Code file, the
Claude Code one wins and One Code tells you. pi's `enabled: false`, a stdio
server's `cwd` and a leading `~/` work as they do in pi. A server whose `env`
or `headers` value runs a command (`"!…"`) is skipped with a note, and pi's
`oauth`, `auth`, `exposure` and `description` settings are ignored.

Definitions may reference environment variables as `$VAR` or `${VAR}` in
the command, arguments, environment, URL, and headers; an unset variable
produces a warning.

Local fixtures verify connections to stdio servers (`command`) and HTTP
servers (`url`), including servers that use server-sent events
(`type: "sse"`). Testing with hosted OAuth services is limited.

### Approve a project's servers

One Code asks before it connects an unapproved server from `.mcp.json`,
`.pi/mcp.json`, or `.claude/settings.local.json`. The prompt shows the
server's command or URL and the environment variables it sets.
Variables that change what runs, such as `NODE_OPTIONS`, `PATH`,
`LD_PRELOAD` or `PYTHONPATH`, are shown with their values; for the rest
only the name is shown, since they usually hold credentials.

Approving the listed servers covers their current configurations. A change
to a command, its arguments, or a server URL asks again. **Use this and all
future MCP servers in this project** also covers new and changed servers
from the same configuration directory. One Code saves these approvals in
`~/.onecode/mcp/project-approvals.json`. **No** keeps the listed servers
disabled for this project until you enable them in `/mcp`. **Esc** skips
them for this session.

Claude Code's `enabledMcpjsonServers` and `enableAllProjectMcpServers`
settings are honored from `~/.claude/settings.json` only.
`disabledMcpjsonServers` is honored from there and from
`.claude/settings.local.json`. A project's own settings files never approve
its servers: a checked-in file, or a `settings.local.json` that arrived
with a copied checkout, would let the repository approve itself. If Claude
Code approved a server in `.claude/settings.local.json`, One Code asks you
once.

In non-interactive runs, unapproved servers are skipped with a note on
stderr.

### Use MCP tools

Each server's tools appear to the model as `mcp__<server>__<tool>` and load
on demand, so a server with many tools doesn't bloat the prompt. Servers
also expose resources, which the model can list and read.

A permission rule naming `mcp__<server>` covers every tool of that server.

### Manage servers

When servers fail to connect at startup, for example with no network, One
Code shows a single line such as `2 MCP servers failed · /mcp`, and
`1 MCP server needs auth · /mcp` for servers waiting on sign-in. Each
server's error is in `/mcp`.

`/mcp` opens the server manager: servers grouped by source (user, project,
plugin), each with its status, tool and resource counts, and any warnings.
**Enter** on a server shows its details and a numbered action list:

- **Reconnect** restarts the connection.
- **Disable** stops the server and cancels any sign-in for it, including one
  you started from an earlier panel. One Code remembers this setting in
  `~/.onecode` for the user or repository. Choose **Enable** to connect again.
- **Authenticate** appears for HTTP servers that need OAuth. It opens your
  browser for sign-in; tokens are stored under `~/.onecode/mcp-auth/` with
  owner-only permissions. Tokens belong to the server's URL and headers, not
  only its name: another server with the same name never receives them, and
  a server whose URL or headers change asks you to sign in again. Only an
  `https` sign-in page (or `http` on your own machine) is opened.

Press the action's number to run it, or **Esc** to go back.
You can dismiss the panel and finish signing in through your browser.
Reloading or ending the session cancels a sign-in still in progress.
