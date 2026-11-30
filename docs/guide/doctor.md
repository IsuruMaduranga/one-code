# Check your setup with doctor

[← One Code user guide](README.md)

`/doctor` is One Code's health check, modelled on Claude Code's. It measures
your setup, reports what a session will use, and can have the model repair
the findings.

## The three forms

| Command | What it does |
|---|---|
| `/doctor` | The checkup. One Code builds the report and hands it to the model, which reviews the findings and proposes or applies fixes. With no model available, it falls back to showing the report. |
| `/doctor report` | Show the report in a scrollable panel without calling a model. It checks for a newer version when online and update checks are enabled. |
| `onecode doctor` | The report from the shell, without starting a session. Bundled app only. |

`/doctor presets` and `/doctor preset <name>` are described in
[Model presets](#model-presets).

## What the report contains

1. **Installation.** Whether you run the bundled app or the extension on
   your own pi, the pi version and whether it's in the tested range, the
   Node version and platform, pi's agent directory, One Code's state
   directory, where Claude Code configuration is read from, and whether a
   newer One Code is available.
2. **Providers.** Each provider with credentials, how many models it
   offers, and where the credential came from. An error when none is
   ready, with the free options named.
3. **Models.** The main model with its price and context window, the
   prompt tier it gets and the rule that set it, the reasoning effort, the
   subagent model and how it was chosen, the auto-mode classifier model and
   your `/auto-mode model` setting, the reader model used by web fetch and
   recaps, how fresh the model catalogs behind the tiers are, and the
   permission mode. A model you chose by hand gets a warning when a newer one
   is available in its line or it's far weaker than your main model, and the
   classifier one also when its context window is smaller than your session's.
4. **Presets.** The three model presets for your provider and the model
   each role would get under each.
5. **Imported configuration.** Every settings file found, with the keys One
   Code uses, ignores, and refuses; the instruction files in context with
   their sizes; the memory folder; agents, skills, and commands by origin;
   plugins; and hooks.
6. **MCP servers.** Each configured server and its source. In a session,
   the report also shows its connection status.
7. **Dependencies.** `git` (required), `rg` (optional), the language
   servers for the languages detected in the project, the commands MCP
   servers need, and the route web search would take. Missing programs
   come with install hints.

Findings are listed first, errors before warnings, each with a suggested
fix. The report is "ready" when at least one provider works, a model is
selected, and there are no errors.

In the panel, press **f** to run the checkup on the report you're reading.

## Model presets

A preset sets the main model and subagent model from the provider you're
connected to, and returns the classifier to the automatic pick. Each preset's
preview shows the classifier its main model would get (see
[Automatic model selection](providers-and-models.md#automatic-model-selection)).
A preset only recommends a main model that's priced, can call tools, and isn't
replaced by a newer model this provider serves. It also skips any model
`/doctor` would flag as having a newer version at about the same price, so a
preset never points you at a model the same report calls outdated.

| Preset | Main model | Subagents | Classifier |
|---|---|---|---|
| `economical` | The lowest input price in the first available tier, checking cheap, workhorse, frontier, then tiny. | Inherit the main model. | Automatic. |
| `balanced` | The lowest input price across workhorse and frontier. If neither is available, the highest input price in the cheap tier, or the tiny tier if that's all the provider offers. | Use the automatic subagent choice, including measured pairings. | Automatic. |
| `quality` | The highest tier available, choosing the highest input price within that tier. | Inherit the main model. | Automatic. |

`/doctor presets` shows what each preset would pick. `/doctor preset balanced`
applies one; the aliases `economy`, `cheap`, `balance`, `max`, `maximum`,
and `best` also work. Applying a preset writes the subagent choice to
`~/.onecode/settings.json` and remembers the main model as pi's
default. Undo the changes with `/model`, `/subagent clear` or `/auto-mode model`.

## The command-line form

```bash
onecode doctor
```

The shell command prints a text report from your saved settings. To see
the model, permission mode, and server connections in a running session,
use `/doctor report` there.

| Exit code | Meaning |
|---|---|
| 0 | No errors. |
| 1 | At least one error-level finding, such as no provider ready. |
| 2 | The doctor itself failed to run. |
