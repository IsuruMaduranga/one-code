# Subagents and workflows

[← One Code user guide](README.md)

One Code delegates work in two ways: subagents for tasks that deserve their
own context window, and `ultracode` workflows for fanning a large job out
across many agents at once.

## Subagents

A subagent is a child agent with its own context window. It does its work
and returns a report, so the noise of an investigation stays out of your
main conversation.

### Where subagents come from

- Five ship with One Code: `general-purpose` (any task), `explore`
  (read-only search), `plan` (design an implementation plan),
  `one-code-guide` (questions about One Code itself; see below), and
  `web-fetch` (reads web pages; see below).
- Markdown definitions in `.claude/agents/` (project) and
  `~/.claude/agents/` (user), each setting an agent's model, tools, and
  system prompt. A project definition wins over a user definition of the
  same name. The `tools` and `disallowedTools` lists read as they do in
  Claude Code: `tools: "*"` means every tool, and an entry written as a
  rule, such as `Bash(git push:*)`, grants or removes the whole tool.
- Plugins can add agents, namespaced by plugin.
- `fork`, a synthetic type that copies the current conversation.

Run `/agents` with no agents running to list the catalog with each agent's
tools.

### Ask One Code about itself

Ask "can One Code…?" or "how do I…?" and the model hands the question to
`one-code-guide`, the way Claude Code uses its `claude-code-guide`. The guide
answers from this user guide, installed with One Code, and from the docs of
the pi you run, so the answer matches your versions. If pi's docs aren't on
disk, it reads pi's published docs, which may describe a newer pi. It never
answers from memory, and it cites the page each fact came from.

It knows your setup too: your custom skills and agents, plugins, MCP
servers, installed pi packages, and which settings you've changed. When One
Code can't do what you want, it tells you so and suggests the smallest way
to get there: an existing setting, a skill, an agent, a hook, an MCP server,
or a pi extension of your own. For an extension it shows where the file goes
and how to install it for the way you run One Code, `onecode install` for
the app or `pi install` on your own pi.

The guide can only read. It uses the shell only for read-only searches,
never edits anything, and reads its docs without asking. It runs on your
subagent model. A `one-code-guide.md` in `.claude/agents/` or
`~/.claude/agents/` replaces it.

### Read web pages

On a frontier or workhorse model, your main conversation has no `web_fetch`
tool. When a page holds the answer, the model hands the URL and the question
to the `web-fetch` agent, the way Claude Code does. The agent fetches the
page, reads it, and sends back only its report, so the page itself never
fills your main context.

Inside the agent, `web_fetch` returns the page text itself rather than a
small model's answer. A long page keeps its first part word for word, and a
smaller model summarizes the rest for the agent's question. The agent has
`web_fetch` and nothing else, and it runs on the `haiku` class of model:
the cheapest capable model on your provider, or your session model where
there is none.

On cheap and tiny models nothing changes: they keep `web_fetch` and get no
`web-fetch` agent, because weaker models delegate less reliably. To keep
`web_fetch` on every model, switch **Web fetch agent** off in `/config`. A
`web-fetch.md` in `.claude/agents/` or `~/.claude/agents/` replaces the
agent.

### Run a subagent

The model delegates through the `Agent` tool. You steer it in plain
language: "use a subagent to find every call site", or "explore this with
the `explore` agent". What happens next:

- **The run starts in the background.** The model receives a task id at
  once and keeps working. The subagent's report arrives as a notification
  when it finishes, mid-turn if the model is still busy, or as a new turn
  if it's idle. In a `-p` or `--mode json` run, the subagent runs to
  completion instead and the report is returned inline.
- **You can keep talking to the model** while agents run.
- **Subagents go through your permission gate.** A subagent's tool calls
  are decided by the same mode, rules, and classifier as the main session,
  and a prompt it triggers is shown to you. Your hooks run inside subagents
  too.
- **A finished agent can be messaged later.** The `SendMessage` tool
  reaches a running agent live, or resumes a finished one from its saved
  session. In a `-p` or `--mode json` run, a resumed agent's turn runs to
  completion and the reply is returned inline. `list_agents` lists the
  session's agents and their status. It also lists other sessions on your
  machine; see [Peer messaging](peer-messaging.md).

Two options change how a subagent runs:

- **Fork.** A forked subagent inherits the whole conversation so far, for a
  task that needs everything you've built up. Forks run on the main
  model and can only be started from the main conversation. Depth is
  limited: the main conversation can start a subagent, and that subagent
  one more, but no further.
- **Worktree isolation.** The subagent gets its own git worktree, branched
  from `HEAD`, so it can edit files without colliding with your working
  tree or other agents. A worktree the agent left unchanged is removed.
  If the agent edited files or made commits there, the worktree is kept
  and its path and branch are reported, so no work is lost.

### Choose the subagent model

Subagents and workflow agents can run on a different model or provider
from the main session. The default is chosen for you. For the models people
use most, a pairing table picks it: an Opus 5.5 session delegates to Sonnet
5.5, an Opus 5 session to Haiku 5.5, GPT-6.1 Sol to GPT-6.1 Terra. For other
models, it's the cheapest model on your provider in your main model's tier or
above, and cheaper than it; if none costs less, subagents run on your main
model. See
[Automatic model selection](providers-and-models.md#automatic-model-selection).

To set the default yourself:

| Command | Effect |
|---|---|
| `/subagent <provider/model-id>` | Save a default for subagents and workflow agents. Short aliases such as `sonnet` or `haiku` work too: by name when your provider has that model, otherwise as that class within your provider. |
| `/subagent inherit` | Use the main session's model. |
| `/subagent auto` | Keep the automatic choice on every provider, even when one of the variables below is set. |
| `/subagent status` | Show the configured default, the model it resolves to, and where the setting came from. |
| `/subagent clear` | Remove the saved default and return to automatic selection. |
| `/subagent` | Open a model picker. |

The choice is saved to `~/.onecode/settings.json`. A saved choice is tied
to the provider it was made on; after switching providers, run
`/subagent status` and pick again if it no longer applies.

`ONECODE_SUBAGENT_MODEL` sets the default from the environment or from the
`env` block of your user or managed settings. Claude Code's
`CLAUDE_CODE_SUBAGENT_MODEL` works the same way, but only on a Claude
session. The `/subagent` setting wins over either variable, so if one of
them is set somewhere you'd rather not touch, `/subagent auto` puts the
automatic choice back.

An agent definition's own `model` field overrides the default for that
agent. Write `model: inherit` to run that agent on the main session's model,
whatever the default is.

### Follow agents live

While agents run, the panel below the editor shows a list: `main` first,
then each agent with its type (or its name, for a fork), its description,
its elapsed time and its token count. Nested agents appear under their
parent. A finished agent leaves the list, and the panel says
`/tasks to see subagents` for a few seconds.

- Press **↓** from an empty editor to focus the rows (after the shells
  chip, if background shells exist).
- **↑** and **↓** select an agent. **Enter** views it.
- **x** stops the selected agent. **ctrl+x** then **ctrl+k** stops every
  running one; it works from the prompt too, and asks first (press it
  again within three seconds). Agents waiting idle for a message keep
  running.
- **Esc** puts you back in the editor and keeps the agent on screen.

### Talk to an agent

Viewing an agent points the editor at it. The editor's border shows the
agent, the empty editor reads `Message @<agent>…`, and whatever you send
goes to that agent. If it's working, it picks the message up mid-turn. If
it's idle, it starts a new turn. Either way, its reply reaches the main
conversation as a notification, the same as its first report did. The
agent stays in the panel, marked `idle`, while you have it open. **PgUp**
and **PgDn** scroll its transcript. To get back, select `main` and press
**Enter**, or press **Esc** in an empty editor. Slash commands and `!`
lines still go to the main conversation.

This is also what `f` in the `/btw` panel is for: it turns a side answer
into a forked agent you can keep talking to.

`/tasks` lists what's running in the background: shells, agents, and the
finished agents you've viewed. **Enter** opens one, **x** stops a running
one, **Esc** closes the list.

`/agents` opens the panel on the newest agent.

## Git worktrees for the whole session

Separately from subagents, the model can move your whole session into an
isolated worktree with `enter_worktree`. It creates a worktree under
`.claude/worktrees/`, branched from your current `HEAD`. Every shell command
and relative path then resolves there, and your main working tree stays
untouched until `exit_worktree` leaves the worktree, keeping or removing
it. Removal is refused while there is uncommitted or unmerged work. Ask for
this when a task will make sweeping changes you want to review before
merging. Subagents and workflow agents started while the session is in the
worktree run there too, and an isolated subagent's own worktree branches
from the worktree's `HEAD`.

## Ultracode workflows

For a big job (a broad audit, a migration, a review worth double-checking),
include the word **`ultracode`** in your message. The model writes a short
JavaScript script that fans the work out across many agents in parallel,
then runs it with the `workflow` tool. Before it writes one, it loads the
bundled `workflow-authoring` skill, the reference for the script API.

By default the model keeps a workflow under 10 agents unless you ask for
more. Change that with `workflowSizeGuideline`, or turn workflows off with
`disableWorkflows`; both go in One Code's settings
([Configuration](configuration.md#settings-reference)).

The keyword arms the turn it appears in. That includes a message you
queue while the model is still working: it arms once the model gets to
your message. (Queued messages need pi 0.86 or later; the `onecode` app
ships with it.) For a longer stretch of
this kind of work, turn the mode on with `/effort ultracode`: it sets the
reasoning effort to `xhigh` and keeps workflow orchestration armed until
you change the effort again. The footer shows `✦ ultracode` while it's
armed.

### How a workflow runs

- The script runs in a separate thread. If a loop blocks that thread for
  about five seconds, One Code stops the run. A script waiting for an agent
  or a promise can keep waiting until you stop it or the run reaches its
  30-minute limit.
- The run goes to the background and the model gets a run id. Progress
  shows in a strip below the editor (**↓** to focus it, **Enter** to open,
  **x** to stop) and in `/workflows`.
- One Code saves the results of completed `agent()` calls from the top-level
  workflow. Calls inside a nested workflow run again on resume.
  With `resumeFromRunId`, One Code checks each top-level call against the
  journal entry at the same position. It reuses matching results until an
  entry is missing or the call's inputs differ. From that point on, it
  makes fresh calls. Parallel stages can issue calls in a different order even
  with the same script and arguments. A background run stops when the
  session ends, but its journal survives.
- A script can carry an output-token target. Once the target is reached,
  new and queued agent calls stop; agents already running finish and can
  land above it.
- Fan-out agents use the subagent default model, so a cheap subagent tier
  keeps a large run affordable while the main conversation stays on a
  frontier model.
- Workflow agents get the tools a subagent gets, your MCP servers
  included. An agent call that names an agent type follows that agent
  file's `tools` and `disallowedTools`, as a subagent does.
- In a `-p` or `--mode json` run, the workflow runs to completion and
  returns its result inline.
- An agent the script runs with `isolation: 'worktree'` gets its own
  worktree, like a subagent. If the agent leaves changes or commits there,
  even when it fails, the worktree is kept: its path shows in the progress
  strip and the agent's detail pane, and the final report lists every kept
  worktree with its branch.

### The run viewer

`/workflows` opens the viewer: a list of phases, the agents in each phase,
and a detail pane with each agent's prompt and output, with a live ticker.

| Key | Action |
|---|---|
| **↑**, **↓** | Move. |
| **Enter** | Open a phase or agent; expand a truncated prompt. |
| **Tab** | Switch to another running workflow. |
| **PgUp**, **PgDn** | Scroll the detail pane. |
| **x** | Stop the running workflow. |
| **s** | Save the script to `.claude/workflows/<name>.js`. A second **s** confirms an overwrite. |
| **Esc** | Go up a level, then close. **q** closes at once. |

From the prompt, `/workflows stop <runId>` stops a run, `/workflows log
<runId>` prints its recent events, and `/workflows list` prints this
session's runs and the saved workflows.

### Save a workflow to reuse

Scripts in `.claude/workflows/` (project) or `~/.claude/workflows/` (user)
can be invoked by name instead of describing the job again. A project
script shadows a user script of the same name. The viewer's **s** key saves
the current run's script there.

## Reasoning effort

`/effort` sets how much reasoning the model spends: `off`, `minimal`,
`low`, `medium`, `high`, `xhigh`, `max`, or `ultracode`. A bare `/effort`
opens a slider (**←** and **→** or **h** and **l** move, **Enter** confirms,
**s** applies the level to this session only).
Levels the current model doesn't support are skipped. **shift+tab** cycles
the plain levels; cycling away from `xhigh` while ultracode is armed turns
ultracode off.

Changing the effort re-caches the conversation, so the next request costs
more than usual. `low`, `medium`, `high` and `xhigh` are saved for the
current model, so a new session on that model starts there; `max` and
`ultracode` last for this session only. `/effort auto` clears the saved
level, and `--thinking <level>` at launch overrides it.

If you haven't chosen a level, the effort you start at depends on the size
of the model. Small models tend to overthink, so cheap and tiny models
start at `low` and workhorse models at `medium`. Frontier models keep the
usual default, `medium`. Switch models and the effort follows the new one.
A subagent started without a level gets the default for its own model,
unless you picked the session's level yourself. Some models skip a level,
so the effort that runs can be a step higher than the default: a model
without `low` runs at the next level it has.

Your own choice always wins. A level you saved for the model, a
`defaultThinkingLevel` in your settings, a launch flag (`--thinking high`,
or a level on the model like `--model openrouter/deepseek/deepseek-v4.1-flash:high`),
or a level you pick in the session with `/effort` or **shift+tab** keeps
the default out of the way, and a level you pick stays when you switch
models. `/effort auto` hands the choice back to the default.
