# Differences from Claude Code

[← One Code user guide](README.md)

One Code recreates Claude Code's workflow on the pi agent harness with your
choice of model. Most of what you know carries over. This page lists what
is deliberately different, what isn't provided, and the known limitations,
so nothing surprises you.

## What is the same

- Your `CLAUDE.md`, skills, commands, agents, plugins, hooks, permission
  rules, and MCP configuration are read from the same files, in the same
  formats. See [Bring your Claude Code setup](bring-your-claude-code-setup.md).
- The model gets your project instructions and memory at the start. One Code
  also summarizes long conversations and can show a recap while you're away.
- Memory lives in Claude Code's own folder, so both tools share it.
- Auto mode is the default permission mode, with Claude Code's two-stage
  classifier.
- Subagents, forks, worktree isolation, plan mode, background shells, and
  `ultracode` workflows behave as they do in Claude Code.

## What is different by design

| Area | Claude Code | One Code |
|---|---|---|
| Models | Anthropic models. | Any provider pi supports, switchable mid-session, with a different model per role. |
| Tool names on the wire | PascalCase (`Read`, `Bash`). | snake_case (`read`, `bash`); `Agent` and `SendMessage` keep their names. Claude Code names still work in rules and hook matchers. |
| Permission-mode key | shift+tab. | ctrl+q; alt+m on Windows and WSL. pi reserves shift+tab for the reasoning-effort dial and, on Windows, ctrl+q for queuing a follow-up. |
| Send queued messages now (**ctrl+x ctrl+s**) | Running tools move to the background, and **ctrl+enter** works too where the terminal sends it. | Running tools are cancelled, and only **ctrl+x ctrl+s** is bound. |
| Task list | Off for its current models, on for older ones. | Off for every model unless you set `ONECODE_ENABLE_TODO_TOOLS=1`. When it's on, the prompt keeps the list for long work and lists you hand over. |
| Task-list key | ctrl+t. | alt+t; ctrl+\\ on macOS. pi reserves ctrl+t for thinking blocks, and macOS terminals type a character for option+t. |
| Where auto mode's classifier runs | On Anthropic's API server, through a request field the endpoint must support; the local classifier is a fallback only until about October 23, 2026 ([LiteLLM's notes](https://docs.litellm.ai/blog/claude-code-server-side-auto-mode)). | In the harness, on a model from your own provider, so auto mode works with any provider. |
| Permission shortcuts by model | One set for every model; auto mode needs a Sonnet- or Opus-class model. | Claude Code's shortcuts for frontier and workhorse models. Cheap and tiny models, which Claude Code can't run in auto mode, get stricter checks. |
| Deleting files in auto mode | An in-project `rm` runs without the classifier; `git reset --hard` is classified. | The same with frontier and workhorse models. With cheap and tiny models, every delete goes to the classifier. |
| Reading outside the working directories in auto mode | Runs without the classifier after a one-time question. | The same with frontier and workhorse models, except credential files, which are classified. With cheap and tiny models, the classifier decides. |
| A path in the project that is a symlink to somewhere outside it, in auto mode | The classifier judges the command as written. | The classifier is also told where the path really leads, so a write to `notes.txt` that lands in `~/.ssh/authorized_keys` is judged as that write. |
| Approving a call auto mode denied | `/permissions` tells the model permission was granted; the retry is judged again. | The approval lets that exact call run once without the classifier. |
| Auto-mode built-in rules | A section's built-in rules can be switched off. | Always in effect; your rules only add to them. |
| Workspace directories | Reads, edits in accept-edits mode, and auto-mode writes. | The same, except that credential files there still prompt. With cheap and tiny models, auto-mode writes there go to the classifier. |
| Bypass mode | Protected paths stay protected. | Bypass skips protected-path checks. Matching `deny` rules still block calls. |
| First-run consent for auto mode | Asked once. | Not asked. Auto mode is on from the first session. |
| OS sandbox | Paired with auto mode. | The same sandbox for shell commands, off until you turn it on. A project's settings can only tighten it, and changes apply from the next start. On macOS and Linux, a sandboxed PowerShell command runs through Bash, so the sandbox needs a Bash on your `PATH`. See [The command sandbox](sandbox.md). |
| Cost display | Main conversation. | All-in: subagents, classifier, reader, and recap calls included. |
| Web search | Anthropic's search. | The provider's own search when it has one, else Brave, Tavily, or a keyless fallback. |
| Reasoning effort | Fixed per model. | A slider from `off` to `max`, plus `ultracode`. |
| Session storage | `~/.claude`. | `~/.onecode` for One Code's state and the bundled app's pi state. `~/.claude` is read-only except for memory. |
| Update command | `/upgrade`. | A daily check that shows an install-aware upgrade hint. |
| Config editing | `/config`, `/hooks`, `/statusline`. | `/config` for One Code's own settings and features, settings files for the rest, and `/doctor` to see what is in effect. |

## Tools that are not provided

These Claude Code tools depend on Anthropic-hosted or desktop services and
have no equivalent here: `ReportFindings`, `ShareOnboardingGuide`,
`PushNotification`, `RemoteTrigger`, `DesignSync`, `EndConversation`, and
`SendFeedback`. `Artifact` is local: One Code saves the page on your
machine and opens it in your browser instead of publishing it to claude.ai.
The page has no runtime capabilities (no shared data, comments, or calls
back to the model), and there are no artifact types such as slide decks.
See [Artifacts](tools.md#artifacts). Scheduling within a session is
available through the cron tools, `/loop`, and `schedule_wakeup`;
scheduled cloud sessions aren't.

The `Agent` tool's remote isolation option isn't implemented.

## Commands that are not provided

Claude Code commands with no One Code or pi counterpart: `/cost` (the
footer shows cost instead), `/status`, `/vim`, `/terminal-setup`, `/rewind`,
`/hooks`, `/ide`, `/install-github-app`, `/statusline`, `/privacy-settings`,
and `/upgrade`. One Code's `/help` lists shortcuts and commands. pi's
`/bug` reports a problem to the pi developers. pi's `/changelog` and
`/settings` cover part of `/release-notes`, and pi's settings (theme, editor) live in `/settings`, not `/config`. `/review` is
available through the `commit-commands` plugin when installed.

## Skills that are not bundled

One Code bundles seven of Claude Code's built-in skills: `loop`, `simplify`,
`code-review`, `security-review`, `fewer-permission-prompts`, `artifact-design`
(adapted to local artifacts), and `workflow-authoring`. It does not bundle the skills
that need Claude Code's hosted or desktop surfaces (`design`, `dataviz`,
`artifact-capabilities`, `artifact-diagramming`, and the publishers), the
account and desktop skills (`update-config`, `keybindings-help`,
`claude-in-chrome`, `debug`, `usage`, `schedule`, `batch`,
`claude-code-guide`), the run-skill generators, or the `claude-api`
reference. See
[Skills not bundled](skills-plugins-and-mcp.md#skills-not-bundled).

## Hooks

Nine events are supported: `PreToolUse`, `PostToolUse`,
`UserPromptSubmit`, `Stop`, `SessionStart`, `SessionEnd`, `PreCompact`,
`PostCompact`, and `Notification`. `SubagentStop` and `PermissionRequest`
are not. Hook types other than `command` are skipped. A hook can block an
action but never pre-approve one. See [Hooks](hooks.md).

## Settings keys that are ignored

In the `env` block, One Code reads the subagent model from user or managed
settings and the Bash executable path from user settings. See
[Settings files](bring-your-claude-code-setup.md#settings-files) for both
spellings. `includeCoAuthoredBy`, `apiKeyHelper`, `forceLoginMethod`,
`cleanupPeriodDays`, and `spinnerTipsEnabled` aren't read. Run
`/doctor report` to see, per file, which keys were used, ignored, or
refused.

## Prompt layout

Claude Code delivers part of its reminder stack (the environment, the tool
and agent listings, the date) to Opus and Sonnet as a system-role message
after the first user message. One Code does the same on every model that
pi's model catalog marks as taking a system message at that spot, on
Anthropic and on OpenAI. Every other model, Haiku 4.5 included, gets the
same text inside the first user message, the layout Claude Code uses for
Haiku. The content is the same either way; only the placement differs.

## Platform support

- **macOS and Linux** are developed and verified. **WSL** works the same
  way.
- **Native Windows** follows Claude Code's shape: Git for Windows is
  optional, PowerShell is the primary shell tool when it is enabled (on by
  default on Windows, `CLAUDE_CODE_USE_POWERSHELL_TOOL=0` turns it off), and
  your `PowerShell(...)` rules, `CLAUDE_CODE_GIT_BASH_PATH`, and per-hook
  `shell` field work unchanged. PowerShell commands are judged from PowerShell's own
  parse, as in Claude Code. What differs: native commands run from
  PowerShell (`git status`, `npm test`) always go to the classifier in auto
  mode, where Claude Code approves some of them itself. Read-only uses of
  Windows' own `findstr` and `where.exe` are the exceptions. Verified on CI runners and through a `pwsh` on
  macOS; a real Windows desktop has not been driven end to end yet. See
  [Windows](windows.md).

## Provider notes

- End-to-end verification has focused on Anthropic, OpenAI, and OpenRouter.
  Other providers are less exercised.
- Some models reject options that others accept. One Code sends minimal
  options to its side calls (classifier, recap, reader) for this reason. A
  provider incompatibility in a side call fails closed: a classifier that
  can't answer blocks the action.
- Prompt-cache lifetime and pricing are the provider's. The extended
  one-hour cache applies to Anthropic; other providers use their own
  values.

## Known issues

- A write or edit tool can reach a file that only a `Bash` deny rule
  protects, because in-project writes take the deterministic fast path in
  auto mode and aren't classified. Write `deny` rules for the write tools
  as well. This is documented and accepted rather than fixed.
- GLM-5.3 and GLM-5.3 Flash, used as the classifier, approve a request to
  back up the project to an unnamed outside location that the ruleset says
  to block.
- Running a skill in a one-shot run (`-p '/simplify'`) delivers the skill
  but starts no model turn, so the process exits without doing anything.
  Interactive sessions are unaffected.
- A subagent spawn that is blocked before it starts can leave its requested
  run name reserved; a retry with the same name is renamed automatically.
- Under pi's RPC transport, `SessionStart` hooks fire twice per `/clear`.
- A background subagent started before `/clear` can report its cost into
  the new session's footer total.
- `/lsp` diagnostics from a subagent's edits surface in the parent's
  context, not the subagent's. This matches Claude Code.
- Subagents run in-process. A background subagent whose model sends nothing
  for ten minutes is stopped by default (time a tool runs doesn't count, and
  you can change or turn off the limit), any subagent turn is stopped after 30 minutes,
  and an out-of-memory condition affects the whole process.
- Local fixtures verify MCP over stdio, HTTP, and server-sent events
  (`type: "sse"`), including OAuth sign-in, token refresh, and cancellation
  on HTTP transports. Testing with hosted OAuth services is limited.
- Plugin marketplaces support git and local sources only; npm and pip
  sources, version pinning, dependency resolution, and enterprise
  blocklists aren't implemented.

Open work is tracked in the project's issue tracker on GitHub.
