# Hooks

[← One Code user guide](README.md)

Hooks are shell commands that run at fixed points in a session. One Code
runs Claude Code's command hooks from your existing settings files, with
the same input, output, and exit-code contract, so hooks you wrote for
Claude Code work unchanged.

## Where hooks come from

Hooks are read from the `hooks` block of these files:

- `~/.claude/settings.json` (user scope)
- Managed settings
- `.claude/settings.json` (project scope)
- `.claude/settings.local.json` (project scope)
- Installed plugins

A project's hooks can run arbitrary code, so they run only after you
approve them once. One Code lists each command from the project's files
and asks "Run this project's hooks?". It asks at startup when the project has a
`SessionStart` hook, and otherwise when you send your next prompt. A turn you
didn't start by typing (a finished background task or a scheduled prompt, say)
asks at the first project hook it would run. The approval is stored in
`~/.onecode/hooks/project-approvals.json` with a hash of the hook
configuration, so any change asks again. Declining is remembered for the
session only. User, managed, and plugin hooks never prompt.

A `-p` or `--mode json` run never asks. It runs the project hooks you've
already approved and skips the rest with a notice.

A `Notification` hook never opens that dialog itself. It fires when you're
away from the terminal, so asking then would keep the hook waiting until you
came back. The dialog your next prompt opens covers the project's
`Notification` hooks too, even when they're the only hooks the project has.
Until you approve, they're skipped. Your user, managed, and plugin
`Notification` hooks run as usual.

Set `disableAllHooks: true` in your user settings to skip user, project, and
plugin hooks. Managed hooks still run unless managed settings also disable
hooks, and a managed value always takes precedence. In a project's
`.claude/settings.json` or `.claude/settings.local.json`, the setting skips only
that project's own hooks, so a repository you clone can't switch off yours.

Only command hooks are supported. Hook entries of type `http`, `prompt`, or
`agent` are skipped with a diagnostic.

## Supported events

| Event | When it runs |
|---|---|
| `PreToolUse` | Before a tool runs. Can block the call or rewrite its input. |
| `PostToolUse` | After a tool returns. Can replace the result or add context. |
| `UserPromptSubmit` | When you submit a prompt. Can block it or add context. |
| `Stop` | When the model finishes a turn. |
| `SessionStart` | When a session starts, resumes, clears, or compacts. |
| `SessionEnd` | When a session ends. |
| `PreCompact` | Before context compaction. |
| `PostCompact` | After context compaction, with the summary. |
| `Notification` | When One Code tells you it is waiting: a prompt has waited a few seconds with no keypress, or a finished turn has sat for a minute. The matcher reads `notification_type`. Runs in the terminal interface only. |

Claude Code's `SubagentStop` and `PermissionRequest` events aren't
supported.

Hooks also run inside subagents: a `PreToolUse` hook that blocks a command
blocks it in a subagent too.

Under pi's RPC transport, `SessionStart` fires twice per `/clear`. This is
a pi behavior.

## What a hook receives

The hook's standard input is a JSON object with these fields:

| Field | Present | Meaning |
|---|---|---|
| `session_id` | Always | The session id. |
| `transcript_path` | Always | The session file, or an empty string when there's none. |
| `cwd` | Always | The working directory. |
| `hook_event_name` | Always | The event name from the table. |
| `tool_name`, `tool_input` | Tool events | Tool and argument names follow the Claude Code hook format. For example, an edit arrives as `Edit` with `file_path`. MCP tools keep their `mcp__…` names. See [Claude Code tool names](tools.md#claude-code-tool-names). |
| `tool_response` | `PostToolUse` | `{ content, is_error }`. |
| `prompt` | `UserPromptSubmit` | The submitted text. |
| `stop_hook_active` | `Stop` | Whether a Stop hook is already running. |
| `background_tasks`, `session_crons` | `Stop` | What will wake the session later: the background tasks still running, and the scheduled jobs (cron jobs, `/loop`, wake-ups). Each is an array, empty when there is none. |
| `trigger` | Compaction events | `manual` or `auto`. |
| `custom_instructions` | `PreCompact` | Instructions passed to `/compact`. |
| `compact_summary` | `PostCompact` | The summary that replaced the context. |
| `source` | `SessionStart` | `startup`, `resume`, `clear`, or `compact`. |
| `reason` | `SessionEnd` | `clear` for `/clear` and `/new`, `prompt_input_exit` when you quit the terminal interface, or `other` (a one-shot run's end, a resume, a fork). |
| `message`, `notification_type` | `Notification` | What you're told, and `permission_prompt` or `idle_prompt`. |
| `agent_id`, `agent_type` | Inside a subagent | Identify the subagent making the call. |

The hook's environment also carries `CLAUDE_PROJECT_DIR`, the parent project
root. A plugin's hook gets `CLAUDE_PLUGIN_ROOT` (the plugin's folder) and
`CLAUDE_PLUGIN_DATA` (a folder for its own data) too. A worktree-isolated child's hooks run in the child's working directory,
while settings and project-hook approval still come from the parent project.
Cancelling a turn stops its running hooks and their descendant processes.

Hook matchers match on the tool name. Claude Code's PascalCase names work.

## How a hook's result is read

| Outcome | Effect |
|---|---|
| Exit code 0 with JSON on stdout | The JSON is read as an envelope; see the following table. |
| Exit code 0 with other output | The hook passes. For `UserPromptSubmit` and `SessionStart`, the output is added to the model's context. |
| Exit code 2 | The action is blocked. Standard error is the reason. |
| Any other exit code | The hook passes and its output is ignored. |
| Timeout | `PreToolUse` and `UserPromptSubmit` block (fail closed). Other events pass. |
| Output exceeds 1,000,000 bytes on either stream | The command stops. `PreToolUse` and `UserPromptSubmit` block; other events show a notice. Incomplete output is not used as a verdict or context. |
| The command could not be started | The hook passes; this is an environment problem, not a verdict. |

Envelope fields honored in a JSON result:

| Field | Effect |
|---|---|
| `continue: false` | Blocks, with `stopReason` as the reason. For `Stop`, ends the turn without requesting another response. |
| `decision: "block"` | Blocks, with `reason` as the reason. |
| `hookSpecificOutput.permissionDecision` | `"deny"` and `"ask"` both block, with `permissionDecisionReason`. `"allow"` is read but never honored; a hook can't pre-approve an action, and the permission gate still runs. |
| `hookSpecificOutput.updatedInput` | Updates the input fields you return for `PreToolUse`. Other fields keep their values. |
| `hookSpecificOutput.updatedToolResult` | Replaces the tool's result (`PostToolUse`). |
| `hookSpecificOutput.additionalContext` | Adds text to the model's context. |
| `systemMessage` | Shown to you. |

A `PreToolUse` block stops the call before the permission gate runs, so no
approval prompt appears for a hook-blocked call. A malformed response from one
hook does not discard another hook's denial.

A blocking `Stop` hook can request at most eight consecutive continuations per
user turn. The ninth block ends the turn with a notice. Hooks still receive
`stop_hook_active` so they can stop requesting continuations earlier.

## Debugging hooks

Set `ONECODE_HOOKS_DEBUG=1` before launching One Code to print each hook's
outcome to standard error. Set `ONECODE_HOOKS_DEBUG=2` to also save the
decisions in `~/.onecode/hooks/hooks-decisions.jsonl`.

## Which shell runs a hook

Hooks run in bash, as in Claude Code: `/bin/bash` on macOS and Linux, Git
Bash on Windows (`ONECODE_GIT_BASH_PATH` points at a different bash;
a value that isn't a bash or sh binary is ignored with a warning). A hook
can ask for PowerShell instead with Claude Code's `shell` field:

```json
{ "type": "command", "command": "Get-Content $env:TEMP\\hook.log", "shell": "powershell" }
```

On a Windows machine without Git for Windows, hooks default to PowerShell.
Matchers accept `Bash|PowerShell` and `Bash,PowerShell` to cover both shell
tools. See [Windows](windows.md).
