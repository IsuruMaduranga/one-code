# Windows

[← One Code user guide](README.md)

One Code on native Windows works the way Claude Code does today: Git for
Windows is optional, PowerShell is the primary shell tool when it is
enabled, and the Windows-specific pieces of your Claude Code configuration
keep working. This page says what that means in practice and what has and
hasn't been verified.

## Install

```powershell
powershell -c "irm https://raw.githubusercontent.com/IsuruMaduranga/one-code/master/install.ps1 | iex"
```

This fetches Node.js when the machine has none and installs the app; with
Node.js 22.19 or later already present, `npm install -g @one-ai/one-code`
does the same. Details, and the script's knobs, are in
[Install on Windows](installation.md#install-on-windows). Git for Windows is
optional; the section below says what it adds.

## Two shell tools

| Tool | When it is active | What runs it |
|---|---|---|
| `powershell` | On by default on Windows. Off elsewhere unless `ONECODE_USE_POWERSHELL_TOOL=1`. | `pwsh.exe`, else `powershell.exe`, from your PATH. On macOS and Linux, a `pwsh` on PATH. |
| `bash` | Whenever a bash exists. | Git Bash (`Program Files\Git\bin\bash.exe`, then `bash.exe` on PATH), or the bash named by `ONECODE_GIT_BASH_PATH`. |

When both are active, PowerShell is the primary shell: the system prompt says
so and the model reaches for it first, with bash alongside for POSIX scripts.
`ONECODE_USE_POWERSHELL_TOOL=0` turns the PowerShell tool off and makes
bash primary again, which is the shape Claude Code had before 2.1.126.

A Windows machine with neither Git for Windows nor PowerShell has no shell
tool. One Code says so at startup, in Claude Code's words, and the fix is to
install one of them.

`ONECODE_GIT_BASH_PATH` is read from your environment or from the `env`
block of your user settings. Claude Code's spellings of these variables,
`CLAUDE_CODE_USE_POWERSHELL_TOOL` and `CLAUDE_CODE_GIT_BASH_PATH`, work too in
Claude-compatible mode; see [Variables with a Claude Code
spelling](reference.md#variables-with-a-claude-code-spelling). A value that isn't a `bash` or `sh`
binary is ignored with a warning, as Claude Code does since 2.1.219.

## The PowerShell tool

The PowerShell tool accepts `command`, `timeout` in milliseconds,
`description`, and `run_in_background`. One Code gives the model PowerShell 7
guidance for `pwsh` and Windows PowerShell 5.1 guidance for `powershell.exe`.
Under the hood it is pi's `powershell` tool, run with `-NoProfile -NonInteractive
-ExecutionPolicy Bypass -Command`, output forced to UTF-8.

`run_in_background` returns a task id at once. Output goes to
`tasks/<id>.output` in the session's temporary folder. The shell appears
below the editor, and the model gets a notification when it finishes. A
foreground command can start with a single `Start-Sleep` whose duration
One Code can confirm is under two seconds. For longer or chained waits
it points to background runs and the monitor tool. `Read-Host`, `Get-Credential`,
`Out-GridView`, `pause`, and interactive git are refused because the shell
has no console to prompt on.

Inside a worktree session, every PowerShell command is prefixed with a
`Set-Location` into the worktree, the way bash commands get a `cd`. The
same git guard applies too: git that would reach your main checkout or
another worktree (through `Set-Location`, `git -C`, `--git-dir`, or a
`GIT_DIR` variable) is refused, and so is git inside a script block, a
call operator or a nested shell, where the guard can't tell which
repository it would touch. Plain `git` statements in the worktree run as
usual.

## Permission rules

`PowerShell(...)` rules use the same shape as `Bash(...)` rules and follow
Claude Code's PowerShell matching:

- Aliases are canonicalized on both sides, so `PowerShell(Remove-Item:*)`
  catches `rm -Recurse build`, `del x`, and `ri y`, and
  `PowerShell(Get-ChildItem:*)` allows `ls` and `dir`. Cmdlet names are
  case-insensitive.
- A command line is split on `|`, `;`, `&&`, `||`, and newlines, outside
  quotes and here-strings. An `allow` rule has to cover every statement; a
  `deny` or `ask` rule fires on any statement, including inside a nested
  `pwsh -Command '…'`.
- A line with a `$(…)` subexpression, a backtick escape, a script block, the
  `&` or `.` call operators, `Invoke-Expression`, or an encoded command is
  never covered by a wildcard or prefix allow rule. An exact rule for the
  literal line still is.
- Unbalanced quoting is a parse failure: no allow rule applies and you are
  asked.

Blanket rules (`PowerShell`, `PowerShell(*)`, `PowerShell(iex *)`,
`PowerShell(Start-Process *)`) are suspended in auto mode like their bash
counterparts. Hook matchers accept `PowerShell`, `Bash|PowerShell`, and
`Bash,PowerShell`.

## Auto mode and plan mode

One Code judges a PowerShell command the way PowerShell itself reads it. It
keeps one PowerShell process running in the background and asks PowerShell's
own parser what the command does: which commands it runs, how each argument
binds to a parameter, and what every alias really points to on your machine.
That process is the same PowerShell the tool runs, so the check and the
command can't disagree about quotes, backticks, or a stray `–` dash. If the
parser can't answer (it's still starting, it crashed, or your machine runs
PowerShell in Constrained Language Mode), nothing gets a shortcut and the
command takes the ordinary route.

Read-only commands run without a prompt or a classifier call. These are
Claude Code's read-only cmdlets, `Get-ChildItem`, `Get-Content`, `Get-Item`,
`Test-Path`, `Resolve-Path`, `Select-String`, `Get-Location`, `Get-Process`,
`Get-Service`, `Get-FileHash`, `Get-Acl`, `Format-Hex`, `findstr`,
`where.exe`, `Write-Output` and `Write-Host`, plus the pipeline cmdlets
they're usually piped through: `Select-Object`, `Sort-Object`,
`Measure-Object`, `Group-Object`, `ConvertFrom-Json`, `Out-String`,
`Out-Null` and the `Format-*` family. `Where-Object` and `ForEach-Object`
count too when their script block only reads `$_` and compares, like
`Where-Object { $_.Length -gt 1kb }`. Each cmdlet is checked parameter by
parameter, so `Get-Content -Wait` or `Get-ChildItem -FollowSymlink` doesn't
qualify. Every path has to land inside the project or one of the harness's
own session directories (auto-memory, the scratchpad, persisted tool output,
this project's transcripts), judged where it resolves, so a symlink out of
the project counts as outside. A UNC path, `~`, a registry or environment
drive, a provider path, or `..` always takes the ordinary route. So does a
cmdlet that takes paths from the pipeline, like `Get-Content list.txt |
Get-Item`, because it reads whatever the list names.

On a frontier or workhorse model in auto or acceptEdits mode, Claude Code's
acceptEdits cmdlets skip the classifier too: `Set-Content`, `Add-Content`,
`Remove-Item` and `Clear-Content` on paths inside the working directories.
The same limits as the bash file commands apply. A wildcard target, a path
outside, a credential or protected file, or removing the project root or a
`.git` goes to the classifier. So does a recursive `Remove-Item` over a
folder with a link inside, because Windows PowerShell 5.1 follows it.
`New-Item`, `Copy-Item` and `Move-Item` are always classified, as Claude Code
always asks about them. On cheaper models every write is classified.

Everything else goes to the auto-mode classifier. The safety floor still
applies. Any PowerShell line that names a permission settings file
(`.claude/settings.json`, `~/.onecode/settings.json`, `.claude.json`,
managed settings) stops for you, whether it reads or writes.

In plan mode, PowerShell commands that One Code recognizes as read-only can
run. A command that visibly writes outside the plan file is refused. A
parsed command it can't confirm is read-only, such as `git status`, can
ask for your approval. See [Plan mode](permissions-modes-and-auto-mode.md#plan-mode).

## Hooks

Hooks run in bash where one exists and in PowerShell on a Windows machine
without Git for Windows. A hook can pick its interpreter with Claude Code's
`shell` field: `"shell": "powershell"` or `"shell": "bash"`. Timeouts kill
the whole process tree through `taskkill /T` on Windows. See
[Hooks](hooks.md#which-shell-runs-a-hook).

## Keys

pi binds a few of its own shortcuts differently on Windows and WSL, where
alt+enter and ctrl+shift+letter do not reach the terminal reliably: queue a
follow-up is ctrl+q instead of alt+enter, restoring queued messages is alt+q
instead of alt+up, transcript search is ctrl+f, paste is alt+v, and cycling
to the previous model is alt+p. Because ctrl+q is taken there, One Code cycles
permission modes with **alt+m** on Windows and WSL (ctrl+q everywhere
else). The footer badge, the startup hints, and `/doctor` name the key that
applies on your machine. Everything else in the [terminal reference](reference.md)
is the same.

## Paths and state

- One Code's state lives in `%USERPROFILE%\.onecode`; Claude Code's
  configuration is read from `%USERPROFILE%\.claude` (or
  `CLAUDE_CONFIG_DIR`).
- The scratchpad directory is under `%TEMP%`.
- The `Shell:` line in the system prompt is the basename of `SHELL`, else
  `COMSPEC`, with `.exe` stripped, the value Claude Code prints.
- Language servers installed with npm are `.cmd` shims on Windows
  (`typescript-language-server.cmd`). One Code finds them on `PATH` and
  starts them through `cmd.exe`, so a plugin's `.lsp.json` can name the
  command the way it does elsewhere.
- Auto mode's shell pre-gate and the worktree guards understand Git Bash's
  path spellings inside a command line: `/c/Users/…` is `C:\Users\…`, and
  `/tmp/…` is your temp directory, which Git for Windows mounts there. A
  path rule with a wildcard is spelled with forward slashes
  (`Read(C:/notes/**)` or `Read(//c/notes/**)`), because a backslash before
  `*` is the escape character.

## What is verified

- The unit suite, including live PowerShell runs, passes on the
  `windows-latest`, `macos-latest`, and `ubuntu-latest` GitHub runners.
- A real model drives both shell tools on the `windows-latest` runner: the
  bash tool under Git Bash and the PowerShell tool under PowerShell 7, each
  running a command whose output has to come back in the tool result. This
  runs as its own workflow whenever the shell-facing code changes.
- Drive-letter, backslash, `C:/` and `~` paths in `Read(...)`/`Edit(...)`
  rules, Windows PowerShell 5.1 (edition text, UTF-8 output, no `&&`),
  stopping background PowerShell commands and timed-out hooks, and
  npm-installed language servers all have Windows-only unit tests that run
  on that runner.
- The PowerShell tool has also been driven through a real model with a
  `pwsh` on macOS, the same way Claude Code's own PowerShell tool was
  captured for reference.
- An interactive session on a real Windows machine (a Windows Server 2025
  VM, the same kernel as the CI runner): the interface in Windows Terminal,
  `alt+m` mode cycling, a permission prompt, plan mode, the PowerShell tool's
  rendering, a background PowerShell shell with its panel and notification,
  diagnostics through an npm-installed language server, and both `/doctor`
  surfaces, with Git for Windows present and with PowerShell alone. Windows
  10 and 11 desktops have not had the same pass; if you hit something there,
  [Troubleshooting](troubleshooting.md) says what to collect.

## Not provided

- No shortcut for most of PowerShell's native commands (`git`, `npm`, `rg`):
  they always go to the classifier in auto mode, where the bash tool
  fast-paths the read-only ones. Windows' own `findstr` and `where.exe` are
  the exceptions: a read-only use inside the project runs without the
  classifier, and plan mode allows it.
- No sandbox on Windows. Claude Code has none there either.
- `defaultShell` for the user's own `!` prefix is pi's to handle; One Code
  does not read it.
