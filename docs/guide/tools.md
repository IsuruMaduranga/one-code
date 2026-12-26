# Tools

[← One Code user guide](README.md)

The model works by calling tools. You don't type tool names; you describe
the task and the model chooses. This page lists every tool One Code gives
the model, what each does, what you see when it runs, and how Claude Code's
tool names map onto them.

Every tool call passes through the permission gate. See
[Permissions, modes, and auto mode](permissions-modes-and-auto-mode.md).

## Eager and deferred tools

Tools come in two kinds:

- **Eager tools** are in every request. These are the tools the model uses
  constantly: `read`, `write`, `edit`, `bash`, `Agent`, `skill`,
  `ask_user_question`, `workflow`, and `tool_search`.
- **Deferred tools** appear in the list by name, sometimes with a short hint.
  The model calls `tool_search` to load the full definition when it needs one.
  If compaction removes the earlier load and calls from the conversation,
  the model might need to load the tool again. Loading tools on demand
  keeps the prompt small across model tiers and providers.

Run `/tools-deferred` to see which deferred tools are loaded and which are
still waiting. The list is fixed once the first request has gone out, so a
tool that appears later (an MCP server that connects slowly, for example)
is announced to the model separately.

## Files and code

| Tool | What it does |
|---|---|
| `read` | Reads a file. Shown as `● Read(path)` in the transcript. |
| `write` | Creates or overwrites a file. The model must read an existing file first unless it's a regular file that's empty or contains only ASCII spaces, tabs, or line breaks. |
| `edit` | Replaces an exact string in a file. Shown as `● Update(path)`. The model must read the file first, even if it's blank, and read it again if its contents change on disk. |
| `notebook_edit` | Edits a Jupyter notebook cell: replace, insert, append, or delete. Editing a code cell clears its outputs. Deferred. |

There are no dedicated search tools. The model searches files and their
contents through `bash` on every tier, as in Claude Code.

The read-before-write and stale-edit guards track file **content**, not tool
calls, so a file the model changed through a shell command is tracked too.
When a file changes outside the model's view (you edited it, a formatter
ran, a `git checkout` happened) the model is told, with the changed lines,
and must re-read the file before editing it. A file that disappears is
reported as deleted or moved.

## Shell

`bash` runs a shell command. A command in the foreground stops after its
`timeout` (in milliseconds, at most 600000), or after two minutes when the
model gives none, as in Claude Code. Its `run_in_background` option starts the
command detached and returns a task id. One Code writes the log to
`tasks/<id>.output` in the session's temporary folder and notifies the
model when the command finishes. A background shell shows up in the shells
section of the panel below the editor. See
[Tasks and background work](tasks-and-background-work.md).

`powershell` is the primary shell tool on Windows. If Git for Windows is
installed, the model also has `bash`. On other platforms, set
`ONECODE_USE_POWERSHELL_TOOL=1` with `pwsh` on your PATH to enable it.
PowerShell uses the same background option and panel as Bash. The model
gets instructions for the installed edition, PowerShell 7 or Windows
PowerShell 5.1. Permission rules use
Claude Code's `PowerShell(...)` form. See [Windows](windows.md).

Some command shapes are refused before they run, with a message that steers
the model to a better route:

- A foreground command that starts with `sleep`, or a polling loop that
  sleeps, when the wait isn't provably short. The model is told to use
  `run_in_background` or `monitor` instead.
- A command that would orphan a process (`nohup`, `setsid`, or a trailing
  `&` with no `wait`).
- An interactive program that would stop responding without a terminal:
  `vim`, `git rebase -i`, `git add -p`, `watch`, and similar.
- Inside a worktree session, a git command aimed at a different checkout.

## Web

| Tool | What it does |
|---|---|
| `web_search` | Searches the web. Uses your provider's own search when it has one (Anthropic, OpenAI, Gemini, xAI); otherwise falls back to Brave, then Tavily, then Exa's free keyless endpoint. Results from the keyless endpoint are labelled, and the first use in a session shows a warning. See [Web search](providers-and-models.md#web-search-on-providers-without-a-search-api). Deferred. |
| `web_fetch` | Fetches a URL and converts it to readable Markdown. Follows same-host redirects; reports cross-host redirects instead of following them. Responses are cached for 15 minutes. With a `prompt`, a small reader model on your provider answers the question against the page, so the page itself stays out of your context; if the reader fails, the raw page is returned with a note. Deferred. On frontier and workhorse models the main conversation reads pages through the `web-fetch` agent instead; see [Read web pages](subagents-and-workflows.md#read-web-pages). |
| `url_context` | Gemini's page-context tool, available only when a Gemini model is in use. Deferred. |

## Delegation

| Tool | What it does |
|---|---|
| `Agent` | Starts a subagent with its own context window. Runs in the background and returns a task id; the result arrives as a notification. Supports forking the current conversation and isolating the agent in a git worktree. |
| `SendMessage` | Sends a message to an agent that was started earlier: a running one receives it live, a finished one is resumed from its saved session. Deferred. |
| `list_agents` | Lists the agents started in this session and their status. |
| `workflow` | Runs a JavaScript script that coordinates many agents. This is the `ultracode` mechanism. |

See [Subagents and workflows](subagents-and-workflows.md).

## Planning and asking

| Tool | What it does |
|---|---|
| `enter_plan_mode`, `exit_plan_mode` | Switch into plan mode and ask you to approve the plan file. Deferred. See [Plan mode](permissions-modes-and-auto-mode.md#plan-mode). |
| `ask_user_question` | Asks you up to four structured questions in a tabbed dialog. See [The terminal interface](terminal-interface.md#the-question-dialog). |
| `skill` | Runs a skill by name. See [Skills](skills-plugins-and-mcp.md#skills). |

## Artifacts

`artifact` saves a self-contained HTML page the model wrote (a report, a
dashboard, a visual explainer, a small tool) and opens it in your default
browser. Claude Code publishes these pages to claude.ai; One Code keeps them
on your machine under `~/.onecode/artifacts/`, so nothing is uploaded.
Before writing a page, the model loads the bundled `artifact-design` skill,
which holds the page rules: a real title, light and dark themes, and a
layout that works at phone width.

The page opens under a slim bar. The home icon goes to the gallery, and
**Download** saves the page as an HTML file. The title opens a menu with the
version and update time, Download HTML, Copy file path, Reload, the page
without the bar, the list of versions, and All artifacts. Claude Code's
Share and Chat buttons are left out, since there is no server behind a local
artifact.

When the model publishes the same file again with changed contents, the
artifact is updated in place as a new version, and every earlier version is
kept. Publishing unchanged contents keeps the current version. Pick an earlier
version from the title menu to view or download it. The browser tab does not
reload by itself, so refresh it to see the update.

`~/.onecode/artifacts/index.html` is a gallery of every artifact, newest
first, with links to each earlier version and a Download button. Run `/artifacts` to pick one and open it, save a copy to
`~/Downloads`, show its path, or delete it. To stop the browser opening on
each new artifact, set `artifacts.autoOpen` to `false` (see
[Settings reference](configuration.md#settings-reference)). Over SSH, or on
a machine with no display, the model gives you the file path instead.

Publishing passes through the permission gate like any other tool, and in
plan mode it is refused. Deleting always asks you first. Deferred.

## Tasks and background work

| Tool | What it does |
|---|---|
| `task_create`, `task_get`, `task_list`, `task_update` | Maintain the structured task list shown in the pinned widget. Deferred, and off unless `ONECODE_ENABLE_TODO_TOOLS=1`. |
| `monitor` | Watches a long-running command or a WebSocket and reports each output line as an event. Deferred. |
| `task_stop` | Stops a background task. Deferred. There's no tool to fetch a task's output: a notification brings each result, and the model reads a shell's or monitor's log file with `read`. |
| `yield` | Pauses the model until a background agent, shell or monitor reports, so it waits in one call instead of polling. Offered to every model except Claude models, which end their turn and wait for the notification. |
| `schedule_wakeup` | Schedules the next iteration of a self-paced `/loop`. The pending wake-up shows in `cron_list`. |
| `cron_create`, `cron_list`, `cron_delete` | Schedule a prompt on a cron expression within the session, list the jobs, or cancel one. A fixed-interval `/loop` uses them. Deferred. |

See [Tasks and background work](tasks-and-background-work.md).

## Worktrees

`enter_worktree` creates a git worktree under `.claude/worktrees/`, branched
from the current `HEAD`, and moves the session into it: every shell command
and relative path then resolves there, and your main working tree is
untouched. `exit_worktree` leaves it, either keeping the worktree or
removing it; removal is refused while the worktree has uncommitted or
unmerged work unless the model passes `discard_changes`. The worktrees
directory ignores itself in git. Both tools are deferred.

## Diagnostics

`lsp_diagnostics` asks a language server for the diagnostics of one file.
Separately, after every round of edits, new diagnostics from every running
server are attached to the last tool result as a `<new-diagnostics>` block,
including diagnostics in other files that the edit broke. See
[Language-server diagnostics](configuration.md#language-server-diagnostics).
Deferred.

## MCP

Every tool an MCP server provides appears as `mcp__<server>__<tool>`,
deferred until needed. `list_mcp_resources`, `read_mcp_resource`, and
`read_mcp_resource_dir` read the resources servers expose. See
[MCP servers](skills-plugins-and-mcp.md#mcp-servers).

## Tool discovery

`tool_search` loads deferred tools. The model passes exact names
(`select:monitor,task_stop`), a required term (`+notebook`), or free
keywords. If the model calls a tool it hasn't loaded yet, the call fails
and the model is steered to `tool_search`.

## Behavior in non-interactive runs

In `-p` and `--mode json` runs the process exits when the turn settles, so
nothing can run in the background. Tools that would detach work run to
completion instead and return the output in their result: `bash` and
`powershell` with `run_in_background`, `Agent`, `monitor`, and `workflow`.
A shell command run this way holds the run like a foreground command, so it
stops at the same timeout, two minutes unless the model gives another, and
the result says so. Timers such as
`schedule_wakeup`, `cron_create`, and `/loop` never fire in these modes.

Give a scripted run its own deadline. One Code has no idle timeout on a
provider response, so a stream that stalls mid-reply keeps the process
waiting indefinitely. Wrap the call in your script:

```bash
timeout 180 onecode --mode json -p "…" </dev/null
```

The `</dev/null` matters too: in `-p` mode piped standard input is read as
part of the prompt, so a run inside a shell script that reads its own body
from stdin would hand the rest of the script to the model.

## Claude Code tool names

Claude Code's tool names are accepted in permission rules and hook
matchers, and mapped to One Code's names. Case is ignored.

| Claude Code | One Code |
|---|---|
| `Bash` | `bash` |
| `PowerShell` | `powershell` |
| `Read`, `Write`, `Edit` | `read`, `write`, `edit` |
| `Grep`, `Glob`, `LS` | `grep`, `find`, `ls` |
| `NotebookEdit` | `notebook_edit` |
| `Artifact` | `artifact` |
| `WebFetch`, `WebSearch` | `web_fetch`, `web_search` |
| `Task`, `Agent` | `Agent` |
| `SendMessage` | `SendMessage` |
| `ListAgents` | `list_agents` |
| `Skill` | `skill` |
| `ToolSearch` | `tool_search` |
| `AskUserQuestion` | `ask_user_question` |
| `Workflow` | `workflow` |
| `TaskCreate`, `TaskGet`, `TaskList`, `TaskUpdate` | `task_create`, `task_get`, `task_list`, `task_update` |
| `TodoWrite` | `task_create` |
| `TaskStop` | `task_stop` |
| `Monitor` | `monitor` |
| `ScheduleWakeup` | `schedule_wakeup` |
| `CronCreate`, `CronList`, `CronDelete` | `cron_create`, `cron_list`, `cron_delete` |
| `EnterWorktree`, `ExitWorktree` | `enter_worktree`, `exit_worktree` |
| `LSP` | `lsp_diagnostics` |
| `ListMcpResourcesTool`, `ReadMcpResourceTool`, `ReadMcpResourceDirTool` | `list_mcp_resources`, `read_mcp_resource`, `read_mcp_resource_dir` |
| `mcp__<server>__<tool>` | Unchanged |

Claude Code tools that have no One Code equivalent are listed in
[Differences from Claude Code](differences-from-claude-code.md#tools-that-are-not-provided).
