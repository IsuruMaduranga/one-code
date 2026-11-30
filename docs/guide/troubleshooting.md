# Troubleshooting

[← One Code user guide](README.md)

Symptoms you might hit, what causes them, and what to do.

## Start with the doctor

Most setup problems show up in the report:

```bash
onecode doctor
```

Inside a session, `/doctor report` includes the model, permission mode,
and server connections in use there. Run `/doctor` for help fixing a
finding. See [Check your setup with doctor](doctor.md).

## Installation and startup

**`onecode requires Node >= 22.19`.** The bundled app refuses to start on
older Node, because pi crashes at import time there. Install Node 22.19 or
later, or use the Homebrew formula, which installs Node for you.

**`brew install` says no matching version was found.** Homebrew refuses
npm packages published less than a day ago. Wait a day after a release, or
install with `npm install -g @one-ai/one-code` in the meantime.

**The banner shows `model none`.** No provider has credentials. Run
`/login`, or set a provider key such as `ANTHROPIC_API_KEY` before
launching. Two providers offer free models; see
[Connect your first provider](providers-and-models.md#connect-your-first-provider).

**A warning says the pi version is outside the tested range.** This appears
on the extension installation when your pi is newer or older than the
versions One Code was tested against. Most things keep working; if
something breaks, pin pi to a tested version or use the bundled app, which
pins pi itself.

**`Failed to load extension` on startup.** The extension package and the
pi it runs on are out of step. On the bundled app, reinstall it. On your own
pi, run `pi update npm:one-code-extension`, and update pi itself with
`pi update` if it's older than 1.0.0.

**The stock pi first-run wizard didn't appear.** The bundled app seeds
pi's settings with the One Code theme, quiet startup, and full-screen mode
on first run, so there's nothing to ask.

## Permissions

**Auto mode is missing from the mode cycle.** Auto mode needs a model to
run its classifier. Connect a provider.

**ctrl+q queues a follow-up instead of changing the mode.** On Windows and
WSL that is pi's own binding for ctrl+q. The mode key there is alt+m; the
footer badge names it.

**Everything prompts, even in auto mode.** Auto mode pauses after several
blocked actions in a row and prompts you once; approving resumes it. Also
check `/permissions` for an `ask` rule that covers the action.

**An allow rule I wrote has no effect in auto mode.** Broad execution rules
(`Bash(*)`, wildcarded shells, interpreters and wrappers, delegation rules)
are suspended in auto mode so they can't bypass the classifier. Session
grants from the approval prompt are also ignored there. Narrow the rule or switch to
accept-edits or manual mode.

**A project's `defaultMode: "auto"` is ignored.** Project-scope settings
may not select auto or bypass mode. Set the default in your user settings
or pass `--permission-mode auto`.

**My default permission mode has no effect.** Put `defaultMode` inside
`permissions` in `~/.claude/settings.json` for Claude-compatible mode or
`~/.onecode/settings.json` for independent mode. Launch flags and a
resumed branch's saved mode take precedence over that default.

**The model is denied a write to `.claude/settings.json`.** The auto-mode
safety floor never lets the model change the gate's own configuration
unattended. Approve the prompt, or make the edit yourself.

**Every action is denied in a `-p` run.** Nothing can prompt in a
non-interactive run, so anything that would have prompted is denied. Add
allow rules, or use auto mode with a provider that can run the classifier.

## Auto-mode classifier

**Actions are blocked with a message about the classifier being
unavailable.** The classifier model couldn't be reached or returned
nothing usable; the gate fails closed. Check `/auto-mode config` for the
model in use, and `/doctor report` for provider credentials. Set
`ONECODE_AUTO_MODE_DEBUG=1` to see each verdict on stderr.

**The classifier approves or blocks something it shouldn't.** A cheap-tier
classifier is a measurably weaker boundary than a workhorse- or
frontier-tier one. Choose a stronger classifier with `/auto-mode model`, or
a stronger main model.

## Models and providers

**The subagent model is stale after switching providers.** A saved
`/subagent` choice from another provider no longer applies. Run
`/subagent status`, then `/subagent clear` or pick a model on the current
provider.

**Cache-hit in the footer is low.** Changing the model or the effort level
re-caches the conversation once. A `-p` run and every subagent use the
provider's short cache lifetime. A persistent low rate on an interactive
session is worth reporting.

**A side call failed on a Gemini or OpenAI model with a message about
reasoning or temperature.** Some models reject an option others accept.
One Code avoids these options in its side calls; if you still see this,
report the model and error. The reader model is selected automatically;
`/auto-mode model` chooses the classifier.

## Web search

**A warning about Exa's free keyless endpoint.** Exa answered the search.
If you already configured a search service, expand the tool result to see
whether an earlier service failed. Check `webSearch.order` if you changed
the order. To configure a service, set `BRAVE_SEARCH_API_KEY` or
`TAVILY_API_KEY`, or add its key to `~/.onecode/settings.json`. See
[Web search](providers-and-models.md#web-search-on-providers-without-a-search-api).

## Language servers

**No diagnostics appear after edits.** The language server must be on the
`PATH` One Code was launched with. Run `/lsp` for each server's status and
`/doctor report` for install hints.

**TypeScript diagnostics fail with a message about `lib/tsserver.js`.**
TypeScript 7's native compiler doesn't ship that file, and
`typescript-language-server` needs it. Install a TypeScript 5.x development
dependency in the project, then ask One Code to check diagnostics for a
TypeScript file. That request retries the built-in server in the same session.

## MCP servers

**A server from `.mcp.json` is disabled.** Project servers run only after
you approve them. Open `/mcp`, select the server, and choose Enable.

**A server asks for approval again.** If you approved an individual
configuration, a change to its command, arguments, or URL asks again.
Pressing **Esc** at the approval prompt skips the server for one session.
See [Approve a project's servers](skills-plugins-and-mcp.md#approve-a-projects-servers).

**A server needs sign-in.** Open `/mcp`, select the server, and choose
**Authenticate**. If a connected server's grant expired and the panel offers
**Reconnect**, choose it first. When the server asks for sign-in, choose
**Authenticate** to start a new browser sign-in. One Code saves tokens in
`~/.onecode/mcp-auth/`.

## Hooks

**A project's hooks don't run.** One Code asks at startup for a
`SessionStart` hook. For other hooks, send a prompt so you can review the
project's commands. If you declined earlier in this session, restart to
get the question again. See [Where hooks come from](hooks.md#where-hooks-come-from).

**A hook blocks a call with no message.** A `PreToolUse` or
`UserPromptSubmit` hook that times out blocks by design. Set
`ONECODE_HOOKS_DEBUG=1` to see each dispatch and outcome.

## Sessions

**My background shells are gone after `/clear`.** Background work ends
with the session. The new session lists what was stopped.

**A resumed session is in a different permission mode.** One Code restores
the branch's saved mode. A mode flag takes precedence when you launch the
process, and a saved bypass mode needs separate authorization. See
[Choose the starting mode](permissions-modes-and-auto-mode.md#choose-the-starting-mode).

**The `/effort` level reset after a restart.** `/effort` saves `low`,
`medium`, `high` and `xhigh` for the model you're on, so a level set on a
different model, a `max` or `ultracode` level, or one picked with **s**
(this session only) doesn't come back. Set it again on this model, or pass
`--thinking <level>` at launch.

## Interface

**PgUp and PgDn do nothing in a panel.** In full-screen mode pi uses them
for its scrollback. Use the keys the panel's footer names (**Space** and
**b** page in the doctor report, for example).

**I want pi's own banner, footer, or spinner back.** Set `ONECODE_NO_BANNER=1`,
`ONECODE_FEATURES_OFF=footer`, or the other toggles listed in
[Environment variables](reference.md#environment-variables).

**On Windows the model has no shell tool, or the wrong one.** With Git for
Windows installed you get `bash` plus `powershell`; without it, `powershell`
alone. Set `ONECODE_USE_POWERSHELL_TOOL=0` to hide the PowerShell tool
or `=1` to force it on (it also works on macOS and Linux with a `pwsh` on
PATH). A startup warning names a `ONECODE_GIT_BASH_PATH` that was
ignored and why. If you report a Windows problem, include the shells on your
PATH (`where bash`, `where pwsh`, `where powershell`), the value of those two
variables, and whether the command came through `bash` or `powershell`.
See [Windows](windows.md).

## Getting help

Report problems at the project's GitHub repository. Include the output of
`onecode doctor`, your platform, and the model and provider in use.
