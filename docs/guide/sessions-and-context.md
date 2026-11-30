# Sessions and context

[← One Code user guide](README.md)

This page covers what One Code puts into the model's context, how it keeps
long sessions within the context window, what it remembers between
sessions, and how to continue or branch a session.

## What the model sees at the start

The first message of every session carries a context block built the same
way Claude Code builds it, so the model reads your instructions exactly as
it would there. The block contains, in order:

1. **Project instructions.** One Code reads your global `~/.claude/CLAUDE.md`
   and the `CLAUDE.md` and `CLAUDE.local.md` files on the path to your
   working directory. By default, it reads project `AGENTS.md` files when
   that path contains no project `CLAUDE.md` or `CLAUDE.local.md`.
   See [project instruction settings](bring-your-claude-code-setup.md#project-instructions-claudemd).
2. **The auto-memory index.** The first 200 lines or 25,000 characters of
   `MEMORY.md` from the repository's memory folder. When the index is
   longer, a warning line after it tells the model how much was cut. See
   [Memory](#memory).
3. **Your email**, from `git config user.email` (or `GIT_AUTHOR_EMAIL` or
   `EMAIL`), for attribution.
4. **Today's date**, as your own clock shows it. If a session runs past
   midnight, the model hears the new date on its next turn.

`@path` references inside a `CLAUDE.md` load shared instructions recursively.
Paths resolve relative to the importing file; `~/` resolves to your home
directory. References inside code spans and fenced blocks are left alone.

A `CLAUDE.md` larger than 40,000 characters, or a set of instruction files
whose total exceeds that, triggers a warning at startup so you can trim it.
Run `/memory` to open any of these files.

### External instruction imports

At interactive startup, One Code asks **Allow external CLAUDE.md file imports?**
when project instructions (including `AGENTS.md`, private local instructions,
and startup `.claude/rules`) import files outside the working directory.
**No, disable external imports** is the default; Escape also records No.
User-global instruction imports do not require this project approval.

Both answers are remembered in `~/.onecode/projects/<slug>/settings.json`,
never in Claude Code's files or the checkout. Subdirectories, symlink aliases,
and linked worktrees share their repository's answer; outside Git, it applies
to the working directory. Yes also covers future external imports. Only allow
this for projects and imported files you trust, never third-party repositories.

Use `/config` → **External CLAUDE.md includes** to change the answer. The row
appears when external imports are detected. Changes affect future instruction
loads (including nested instructions and compaction), not text already in the
conversation or its frozen first-message block. Starting a new session loads
the instructions under the saved answer.

Print/JSON runs without a UI never ask and leave unapproved external imports
out of context without recording a decision. Pi's RPC mode has a dialog UI:
clients must answer the `extension_ui_request` before the first model request.

### ONECODE.md

Instructions that only One Code should read go in `ONECODE.md`
(`onecode.md` and `One Code.md` also work). Claude Code never reads this
file. One Code adds it as a separate block after the Claude Code context,
marked as taking precedence, so the order is ONECODE.md, then CLAUDE.md,
then AGENTS.md. A global `~/.onecode/ONECODE.md` is read too.

Use it for instructions that mention One Code features, such as the
`ultracode` keyword or a subagent model preference, without confusing a
real Claude Code session on the same repository.

### The system prompt

The system prompt is an adaptation of Claude Code's, chosen by the
capability of the model in use. Stronger models receive a terse prompt;
smaller models receive more guidance. It ends with a git status snapshot
(branch, main branch, user, working-tree status, recent commits) taken once
per session. A status
longer than 2,000 characters is cut there, with a note telling the model
to run `git status` itself, as Claude Code does. See
[Prompting adapts to the model](providers-and-models.md#prompting-adapts-to-the-model).

## Memory

One Code keeps per-repository memory in the same place Claude Code does:
`~/.claude/projects/<slug>/memory/`, where the slug is derived from the
repository root (or the working directory outside a repository). Worktrees
and subdirectories of one repository share one memory folder. This is the
one place One Code writes under `~/.claude`, so a real Claude Code session
on the same repository reads the same memories.

In independent mode the folder is `~/.onecode/projects/<slug>/memory/`
instead, and Claude Code doesn't see it. See
[Run One Code on its own setup](bring-your-claude-code-setup.md#run-one-code-on-its-own-setup).

The model writes one file per memory and keeps an index in `MEMORY.md`.
When the index grows near its limit (200 lines or 25,000 characters), the model is
warned; past the limit, a write to it still succeeds but returns an error
so the model trims the index.

Run `/memory` to open the memory folder or any instruction file. Files open
in `$VISUAL` or `$EDITOR`; folders open in your file manager. The two rows
at the top are settings, and both take effect from the next session:

- **Auto-memory** turns memory on or off. Off, the model gets no memory
  instructions and no `MEMORY.md` index, and the memory folder isn't
  offered. It's saved as `autoMemoryEnabled` in `~/.onecode/settings.json`,
  Claude Code's setting name, and `ONECODE_DISABLE_AUTO_MEMORY=1` (or
  Claude Code's `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`) overrides it.
- **Config sources** switches between Claude-compatible and independent
  mode. It asks you to confirm with a second **Enter**.

## The context window

### Compaction

When the conversation approaches the context limit, One Code replaces the
older part with a summary, using Claude Code's compaction instruction: the
summary keeps the request and intent, key concepts, the files touched,
errors and fixes, every user message, pending tasks, and the current work.
The summary also points the model at the session file so it can search the
full transcript if it needs a detail.

Run `/compact` to compact at any time; you can pass instructions about what
the summary should focus on. Compaction that happens because the context is
full is more expensive than a manual or threshold compaction, because it
can't reuse the cached prefix of the conversation.

Set `ONECODE_FEATURES_OFF=compaction` to use pi's own summary instead.

If you step away from a big session, One Code compacts it before the prompt
cache runs out. On Claude models the session's cache lasts an hour, and once
it expires your next message pays to write the whole conversation to the cache
again. So after 54 idle minutes, a session holding 200,000 tokens or more is
compacted while reading the cache is still cheap, and you'll see "Compacted
while idle, before the prompt cache expired". It holds off while a turn is
running or if you typed in the last minute. Set `ONECODE_FEATURES_OFF=idle-compact` to turn
it off.

### The token budget line

Like Claude Code, One Code tells the model how many tokens it has left in
the current turn: a `<total_tokens>` line appears in the system prompt, at
the end of every user message, and after every tool result. The budget is
15,000,000 tokens per turn, Claude Code's own figure. Set
`ONECODE_TOTAL_TOKENS_BUDGET` to change it or `ONECODE_FEATURES_OFF=context-budget` to remove it.

### Thinking blocks and the cache

On Anthropic's own API, One Code asks the provider to keep earlier thinking
blocks in place rather than strip them, because stripping them invalidates
the prompt cache on older models. This is on by default for
`api.anthropic.com` and off for Bedrock, Vertex, and proxies. Set
`ONECODE_CLEAR_THINKING=1` to force it on elsewhere or `ONECODE_CLEAR_THINKING=0` to
turn it off.

### The prompt cache

Interactive sessions ask the provider for an extended cache lifetime (one
hour on Anthropic; provider-dependent elsewhere), so a pause between turns
doesn't re-send the whole conversation. Subagents, workflow agents, and
`-p` or `--mode json` runs use the provider's short default. Set
`PI_CACHE_RETENTION` yourself to take over the choice. The footer shows the
cache-hit rate of the latest turn.

pi can also keep the cache warm while you're away, by re-sending the last
request with a one-token reply just before the cache runs out. One Code
lets pi warm the cache during a turn but stops the warms pi would send
while the session sits idle. If you set `cacheWarming` yourself in pi's
global settings (`~/.pi/agent/settings.json`, or
`~/.onecode/agent/settings.json` in the `onecode` app), One Code leaves
every warm to pi and your choice stands.

Changing the reasoning effort or the model re-caches the conversation, so
one request after such a change costs more than usual.

## Scratch space and large output

Each session gets a scratchpad directory under the system temp directory,
named by project and session. The model is told to use it for temporary
files instead of `/tmp`; writes there need no approval.

Tool output larger than 50 KB (30,000 characters for a shell command)
isn't truncated. It's written to a file under the session directory, and
the model receives the path, the size, and a 2 KB preview from the start
of the output in a `<persisted-output>` block, so it can read the part it
needs.

## While you are away

Three minutes after a turn ends, once you haven't typed for 30 seconds, One
Code shows a short recap of what the model was doing and what comes next, prefixed with
`※ recap:`. The recap reads the session's prompt cache on the session's
model (or, when it can't, runs on a cheap model on your provider) using
Claude Code's own recap prompt. It's display-only and never sent back to
the model. Its cost is included in the footer's total.

A recap waits until it's worth it and cheap. It needs at least three user
turns in the session, and two more since the last recap. It doesn't run
while you have a draft in the prompt box, while a background agent or
workflow runs, while a wakeup is scheduled, near your rate limit, or once
the prompt cache has gone cold (about four and a half minutes after the
turn on a five-minute cache). A recap that fails is tried again after the
next idle period, up to three times a turn.

Set `ONECODE_RECAP_IDLE_MS` to change the delay (in milliseconds) or `ONECODE_FEATURES_OFF=recap`
to turn recaps off. The first three recaps of a run end with that reminder.

## Continue, resume, and branch

Session management is pi's own. The commands work the same under `onecode`:

```bash
onecode -c                    # continue the most recent session
onecode -r                    # browse and pick a session to resume
onecode --session <id>        # open a specific session
onecode --fork <id>           # fork a session into a new file
onecode --no-session          # do not save this session
```

Inside a session, `/resume` browses sessions, `/tree` shows the session's
branches and lets you switch between them, `/fork` and `/clone` copy the
session, `/name` names it, and `/export` writes it to HTML.

The resume hint printed when a session ends reads `onecode --session …`
under the bundled app.

### What comes back after a resume or branch switch

Restored from the session file:

- The file-tracker's record of which files the model has read, checked
  against the current contents on disk.
- The structured task list.
- The plan file, when the session was in plan mode.
- The branch's [permission mode](permissions-modes-and-auto-mode.md#choose-the-starting-mode),
  unless a mode flag overrides it at startup. A saved bypass mode alone
  never enables bypass.
- The branch's reasoning effort on resume, unless you specify a level at
  launch, such as `--thinking high`. A `/tree` switch keeps your current
  level unless the selected branch has `ultracode` enabled. In that case,
  One Code restores that branch's ultracode level.
- The history of subagent runs, so a finished subagent can still be
  messaged.

Not restored:

- Background shells, monitors, running subagents, and background workflow
  runs. They stop when a session ends; the next session is told what was
  stopped. A workflow can be resumed from its journal.
- Session-only approvals from the permission prompt.

### Start over

`/clear` starts a new session in the same directory, the same as pi's
`/new`. Running background tasks are stopped and listed. The permission
mode you chose carries over.

### What the model learns about your commands

As in Claude Code, a slash command you run is recorded for the model: the
next message you send carries a short note that the command ran, wrapped in a
caveat telling the model not to act on it. `/clear` opens the new session
with that note, and a model switch records "Set model to …" the way Claude
Code does. Commands that One Code cannot observe (pi's own `/compact`,
`/settings`, `/name`) leave no note.

### The session title

After your first real message, One Code names the session the way Claude
Code does: a cheap model on your provider turns the message into a short
title (Claude Code's own naming prompt), which shows in the terminal tab as
`One Code - <title> - <folder>` and in the session picker. A name you set
with `/name` is never overwritten. The call's cost is included in the
footer's total. Set `ONECODE_FEATURES_OFF=session-title` to turn it off.

## Turn timing

After each turn, a dim line such as `✻ Churned for 6m 59s · done 2:33 PM`
reports how long it took and when it finished, with a random verb, as in
Claude Code. The time follows your locale (`LC_ALL`, `LC_TIME` or `LANG`),
and gains the weekday, then the date, once the turn is a day or a week old.
When background shells are still running, the line adds a count, as in
`· 1 shell still running`. Set `ONECODE_FEATURES_OFF=turn-duration` to turn it off.
