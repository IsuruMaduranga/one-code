# The command sandbox

[← One Code user guide](README.md)

The command sandbox is an operating-system wall around the shell commands
the model runs. The permission gate decides whether a command runs. The
sandbox limits what a command that runs can write and which hosts it can
reach. It is off until you turn it on.

This page explains how to turn the sandbox on, what it limits, how each
permission mode treats a sandboxed command, the `/sandbox` panel, and every
setting.

## Requirements

| Platform | What the sandbox uses | What you install |
|---|---|---|
| macOS | Seatbelt, which ships with macOS. | Nothing. |
| Linux and WSL2 | bubblewrap, with socat for the network proxy. | `bubblewrap` and `socat`, from your package manager. `/doctor` reports either one that is missing. |
| Native Windows | One Code refuses shell commands if both `sandbox.enabled` and `sandbox.failIfUnavailable` are `true`. Otherwise, it runs them without a sandbox. | Not applicable. |

On Ubuntu 24.04 and later, the kernel restricts unprivileged user
namespaces by default, and bubblewrap can't start a sandbox until you lift
the restriction:

```bash
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
```

To keep the setting across restarts, add it to a file in `/etc/sysctl.d`.
As an alternative, add an AppArmor profile that grants `userns` to `bwrap`.
One Code tries one command when it starts the sandbox, and `/doctor` reports
the restriction.

The sandbox is built on Anthropic's open source sandbox runtime, which is in
beta.

## Turn on the sandbox

1. Run `/sandbox`, select **Sandbox commands, with regular permissions**,
   and press Enter. One Code writes the choice to
   `~/.onecode/settings.json`.

   To edit the file yourself instead, add the following to
   `~/.onecode/settings.json` or `~/.claude/settings.json`:

   ```json
   {
     "sandbox": {
       "enabled": true
     }
   }
   ```

2. Start a new session. One Code starts the sandbox with the session, so
   turning it on or off applies from the next start.

3. To confirm, run `/sandbox` and go to the **Config** tab. The tab shows
   whether the sandbox is running, the writable directories, the allowed
   hosts, and the settings in force.

If the sandbox can't start (for example, bubblewrap is missing), One Code
warns you and runs commands without it. To refuse commands instead, set
`failIfUnavailable`.

## What the sandbox limits

The sandbox applies to each Bash command, each PowerShell command, and each
monitor command, and to every process the command starts. It doesn't apply
to the file tools (read, edit, write), hooks, MCP servers, or commands you
run yourself with `!`.

On macOS and Linux, a sandboxed PowerShell command runs through Bash inside
the sandbox, so the sandbox needs a Bash on your `PATH`.

**Writes.** A sandboxed command can write to the following locations only:

- The working directory, or the worktree in a worktree session.
- Your workspace directories. A directory you add with `/add-dir` is
  writable from the next command.
- The session's private temporary directory, which `$TMPDIR` names inside
  the sandbox.
- The paths you list in `filesystem.allowWrite`.

Inside those locations, some paths are never writable: the paths your
`Edit`, `Write`, and `NotebookEdit` deny rules name, the settings files
that hold permission rules, the project's `skills`, `hooks`, `commands`,
`agents`, `rules`, and `workflows` folders, shell startup files, Git hooks,
and Git configuration. So a deny rule such as `Edit(config/prod.yaml)` also
stops `sed -i` or a script from writing that file.

The sandbox also stops a command from making the working directory look
like a bare Git repository, which would let Git outside the sandbox run
settings the command planted. On macOS, `objects`, `refs`, and `HEAD` at
the top of the working directory are never writable. A `config` or `hooks`
entry there is protected when a `HEAD` file sits beside it, or when `config`
is a file. Your project's own `config/` and `hooks/` folders stay writable.

On Linux, bubblewrap protects a path that doesn't exist yet by putting a
placeholder there while the command runs. For a missing protected name,
such as `.mcp.json`, `.pi`, a `.vscode` folder or `.git/info/attributes`,
One Code makes that placeholder an empty, read-only folder, which Git
ignores. The command can't create anything at that name or inside it. While
it runs, the command sees an empty folder there: `test -e .mcp.json` is
true, `test -f .mcp.json` is false, and `cat .mcp.json` reports `Is a
directory`. The placeholders are removed when the command ends. Which names
exist is checked before every command, so a protected file you create
during a session is read-only from the next command on.

A few names can't hold a folder without breaking Git, so on Linux they stay
creatable while they are missing: `.git/commondir`, and `objects`, `refs`,
and `HEAD` at the top of the working directory. One Code checks them after
each command instead. A `commondir` file that appeared in the project's
`.git` while the command ran is removed, and if the command turned the
working directory into a bare repository, its `HEAD` is renamed to
`HEAD.set-aside-by-sandbox`. If either step fails, One Code tells you, so
you can remove the file yourself before you run Git there.

**Reads.** A sandboxed command can read any file your account can read,
except the paths you list in `filesystem.denyRead` and the paths your
`Read` deny rules name. The sandbox doesn't hide your credentials by
default. To hide them, list them.

**Network.** Connections go through a filtering proxy. A host you list in
`network.allowedDomains` is allowed, and a host in `network.deniedDomains`
is refused. For any other host, the permission mode decides, as the next
section describes.

When the sandbox blocks a command, the command fails with an error such as
`Operation not permitted`, and a refused host is named in the result. The
model reads that and either reports it to you or asks to run the command
again outside the sandbox.

## How the permission modes treat sandboxed commands

The sandbox doesn't replace the permission gate. Rules, prompts, and the
auto-mode classifier work as they do without it, with these additions:

| Mode | A host your settings don't list | A request to run outside the sandbox |
|---|---|---|
| Default, accept edits, plan | You're asked. **Yes** holds until the model finishes its turn. You can also allow the host for the session. | You're asked. The prompt says `(unsandboxed)`. |
| Auto | Refused. The model names the hosts the command needs, and the classifier reviews that list with the command. If the classifier approves, the hosts apply to that one command. | The classifier reviews the command. |
| Don't ask | Refused. | Denied, unless an allow rule matches. |
| Bypass | Allowed. | Runs. |

A request to run outside the sandbox never takes a shortcut. A command the
gate normally approves without a prompt, such as `ls`, still needs your
approval or the classifier's when the model asks to run it unsandboxed. An
allow rule that matches the command approves it.

In auto mode, a command that names its own hosts is always reviewed by the
classifier, even when an allow rule matches the command. The hosts a command
names never override `network.deniedDomains`. The hosts hold for that one
command: a background command or a monitor keeps them until it ends.

### Run sandboxed commands without a prompt

By default, a sandboxed command goes through the same prompts as any other
command. To skip the prompt for commands that run inside the sandbox, select
**Sandbox commands, with auto-allow** in `/sandbox`, or set
`autoAllowBashIfSandboxed` in your user settings:

```json
{
  "sandbox": {
    "enabled": true,
    "autoAllowBashIfSandboxed": true
  }
}
```

With this setting, a sandboxed Bash command runs without a prompt in default
and accept-edits modes. `deny` rules and `ask` rules still apply, and a
command that visibly writes to a protected path still prompts you. Auto mode
doesn't change: its classifier reviews sandboxed commands too.

Before you turn this setting on, consider that a sandboxed command can read
most of your files and can run any program in the working directory.

## The /sandbox panel

`/sandbox` opens a panel with three tabs. Press the Left and Right arrow
keys to change tabs, the Up and Down arrow keys to move, Enter to select,
and Esc to close.

| Tab | What you choose or see |
|---|---|
| **Mode** | **Sandbox commands, with auto-allow**, **Sandbox commands, with regular permissions**, or **No sandbox**. |
| **Overrides** | **Allow unsandboxed fallback** lets the model ask to run a command outside the sandbox. **Strict sandbox mode** keeps every command inside it, except your excluded commands. |
| **Config** | The sandbox's state and the rules in force. |

A choice is saved to `~/.onecode/settings.json`. Auto-allow and the
overrides apply at once. Turning the sandbox on or off applies from the next
start. If another settings file holds a value against your choice (for
example, a project that turns the sandbox on), the panel tells you.

In a session without a terminal interface, `/sandbox` prints the Config
tab's lines.

## Settings

All keys go under `sandbox` in a settings file. One Code reads the same keys
Claude Code uses.

| Key | Default | What it does |
|---|---|---|
| `enabled` | `false` | Turns the sandbox on. |
| `allowUnsandboxedCommands` | `true` | Lets the model ask to run a command outside the sandbox. When `false`, the request is ignored and every command stays sandboxed. |
| `autoAllowBashIfSandboxed` | `false` | Runs sandboxed Bash commands without a prompt in default and accept-edits modes. |
| `failIfUnavailable` | `false` | Refuses shell commands when the sandbox can't start, instead of running them without it. |
| `excludedCommands` | none | Commands that run outside the sandbox, such as `docker *`. A pattern is the exact command or a prefix that ends in ` *`. A command with a pipe, a redirect, `;`, `&&`, or a substitution stays sandboxed. Excluded commands go through the permission gate as usual. |
| `filesystem.allowWrite` | none | More writable paths. |
| `filesystem.denyWrite` | none | Paths that are never writable. |
| `filesystem.denyRead` | none | Paths a sandboxed command can't read. |
| `filesystem.allowRead` | none | Exceptions inside a `denyRead` path. An entry that a `Read` deny rule covers is left out, and One Code tells you so when the session starts. |
| `network.allowedDomains` | none | Hosts a sandboxed command can reach without a question, such as `registry.npmjs.org` or `*.pythonhosted.org`. |
| `network.deniedDomains` | none | Hosts that are always refused. |
| `network.allowLocalBinding` | `false` | Lets a sandboxed command listen on a local port, which a development server needs. |
| `network.allowUnixSockets` | none | Unix socket paths a sandboxed command can connect to. |

### What a project's settings can change

A project's `.claude/settings.json` and `.claude/settings.local.json` travel
with the repository, so they can only tighten the sandbox. From those files,
One Code honors the following:

- `enabled: true`
- `allowUnsandboxedCommands: false`
- `autoAllowBashIfSandboxed: false`
- Entries in `filesystem.denyWrite`, `filesystem.denyRead`, and
  `network.deniedDomains`

Everything that widens access counts only from your user settings, One
Code's own settings files, and managed settings. A project can't turn the
sandbox off, add writable paths, allow hosts, or exclude commands.

If your user settings set `allowUnsandboxedCommands` to `false`, that value
holds whatever another file sets.

### When a product sets the sandbox

A product built on One Code can ship its own starting settings, for example
with the sandbox already on. Your settings files then apply over the
product's, as described above. A product can also lock its settings. When it
does, every settings file, your user settings included, is treated like a
project's: you can still tighten the sandbox, but nothing you write turns it
off, adds writable or readable paths, allows hosts or sockets, excludes
commands, or turns on `autoAllowBashIfSandboxed`. Turning the sandbox
feature off, in the environment or in a profile of your own, is ignored
too. The lock covers the
`sandbox` block only: a workspace directory you add with `/add-dir` or
`permissions.additionalDirectories` is still writable, as it is without a
lock. `/sandbox` says when the
product sets or locks the settings, and when the session starts One Code
tells you which of your settings the lock ignored.

## Limits

- The command sandbox covers the model's shell commands. The permission
  gate checks the model's file and MCP tool calls. Hook commands and local
  MCP server processes run with your account's access once enabled. See
  [Trusting a project](permissions-modes-and-auto-mode.md#trusting-a-project).
- A sandboxed command can read your files unless you list them in
  `filesystem.denyRead` or deny them with a `Read` rule.
- The sandbox takes your deny rules when it starts. A deny rule you add
  during a session binds the permission gate at once and the sandbox from
  the next start.
- On Linux, bubblewrap protects only real paths, so a write-deny rule with
  a wildcard protects the files that match it when each command starts. For
  `Edit(**/.env)`, One Code looks for `.env` files before every sandboxed
  command and makes each one it finds read-only. A file the command creates
  itself isn't covered. The search stays out of `node_modules` and `.git`
  unless the rule names one of them, so a match inside those two folders is
  left to the permission rules. In a folder still too large to search
  quickly (more than 20,000 entries), the whole folder the pattern starts in
  becomes read-only instead. On macOS the pattern applies as written, to
  files created later too.
- On Linux, the placeholder folders for missing protected names show up
  inside a sandboxed command: `ls -A` and `find` list them, and `git clean
  -d` and `git stash -u` warn that they can't remove them and exit with
  status 1, although the rest of their work is done. `git status`, `git
  add`, and `git commit` don't see them.
- On Linux, a sandboxed command can create `.git/commondir`, or `objects`,
  `refs`, and `HEAD` in the working directory, while they are missing. One
  Code undoes them when the command ends, so a long background command
  leaves a window in which they exist.
- An allowed host is allowed for any use. A command that can reach a host
  can send data to it.
- Subagents run their commands in the same sandbox as the main session.
- On Linux, a process that a command leaves running ends when the command
  ends. To keep a process running, such as a development server, start it
  as a background command.
- The sandbox runtime is in beta. For a wall around the whole agent rather
  than its shell commands, run One Code in a container.
