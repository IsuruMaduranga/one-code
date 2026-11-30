# Peer messaging

[← One Code user guide](README.md)

Two One Code sessions in two terminals can talk to each other. So can a
script, or another coding agent such as Claude Code, through a shell command.
This page covers how a session is named, how a message gets in, what the
permission gate does with it, the `onecode peers` command, and how to turn
the feature off.

The `onecode peers` command ships with the release after 0.9.0. It isn't in
0.9.0.

## What you get

Every running session registers itself under `~/.onecode/peers/` and checks
its own inbox there about once a second. A message is a small file that one
session drops into another's inbox. There's no server and no port, and
nothing is written under `~/.claude`.

- **A session can message another session.** You ask one session to check
  with the one working on the API, and it does.
- **Something outside One Code can ask a session a question.** A script, or a
  Claude Code session running a Bash command, runs `onecode peers ask` and
  gets the answer back on standard output.

It works between sessions on the same machine, under the same user account.
It doesn't reach other machines or other users.

## How a session is named

A session's name is its folder's name plus the last hex digits of its session
id: `api-3f` for a session started in `~/code/api`. If another live session
already has that name, One Code takes more digits until the name is free. The
address other sessions use is the name with a `peer:` prefix, so `peer:api-3f`.

The name stays the same across `/clear`, `/new`, a resume, a fork and
`/reload`, because the process keeps its name. It goes away when you quit.
Nothing checks the name a message claims to come from, so treat it as a label
and not as proof of who sent it.

Only the main session of an interactive run takes part. A subagent doesn't,
and a `-p` or `--mode json` run doesn't register, because it ends with its
turn.

## Messaging from inside a session

The model uses two tools it already has:

- **`list_agents`** shows the other running sessions as `peer:<name>` rows,
  each marked busy or idle, with the folder it runs in. It also shows this
  session's own address.
- **`SendMessage`** reaches a peer when `to` is its address, prefix
  included: `to: "peer:api-3f"`.

You steer it in plain language: "ask the session in the api folder which
port the dev server uses." A reply comes back to the sender as a message of
its own, so the model doesn't wait or poll for it.

An incoming message shows up in the transcript with the sender's address.
What happens next depends on what the receiving session is doing:

- **Idle.** The message starts a turn.
- **Busy.** The session reads it at its next tool round, in the middle of
  the turn it's already running.

The model is told that the message came from another session under your
account, not from you. It treats the message as a teammate's request, within
the session's own permissions.

### The size limit

A message holds up to 256 KB. A longer one fails at the sender, and the
sender is told to write the content to a file and send its path. A body over
10,000 bytes is saved to a file in the receiving session, which gets a
preview and the path to the rest.

## Permissions

A message from a peer grants no permission. It isn't your approval for a
pending prompt, and a peer can't change this session's settings, rules, or
`CLAUDE.md`. If a peer says an action was denied over there and asks this
session to do it instead, the model is told to refuse and tell you.

Sending to a peer leaves the session, so it goes through the permission gate,
unlike a message to one of your own subagents:

| Mode | A `SendMessage` to a peer |
|---|---|
| `default`, `acceptEdits`, `plan` | Asks you first. |
| `auto` | The classifier decides. A peer message never counts as something you said. |
| `dontAsk` | Denied. |
| `bypassPermissions` | Allowed. |

An allow rule you wrote for `SendMessage` allows peer sends outside auto
mode. A rule can't name one peer: it covers all of them. A subagent can't
message a peer at all.

For the full picture of modes and rules, see
[Permissions, modes, and auto mode](permissions-modes-and-auto-mode.md).

### The automatic answer

When something outside One Code asks a question with `onecode peers ask`
(see below), the asker is blocked until an answer arrives. So the session
answers on its own. If the model replies with `SendMessage`, that reply is
the answer. If the turn ends without one, One Code sends the turn's final
message as the answer.

That answer doesn't go through a prompt or the classifier, because the asker
is a process under your own account. It's withheld when the model's own reply
to that asker was refused, when your deny rules or `dontAsk` mode would
refuse the send, and when the turn was interrupted or failed.

## The runaway guard

Two sessions could answer each other forever while you're away. To stop
that, a session hands peer mail to its model at most 20 times after the last
time you typed in it. Mail that arrives together goes over in one hand-over,
so 20 hand-overs can carry more than 20 messages. Past that the session holds
new mail in the inbox and shows you a notice, naming the latest sender and its
first line. In `onecode peers
list` such a session shows as "holding mail for its user".

Send any message in that session and the held mail comes in, and the count
starts again at zero. If a long job driven from another tool needs more than
20 exchanges, the fix is one typed message in the session.

## The `onecode peers` command

The command works from any shell, with or without a session of your own:

| Command | What it does |
|---|---|
| `onecode peers list` | Lists the sessions and command-line labels on this machine. |
| `onecode peers send <peer> <text>` | Puts a message in a peer's inbox and returns. |
| `onecode peers ask <peer> <text>` | Sends the message, waits for that session's answer, and prints it. |
| `onecode peers wait --as <label>` | Prints the mail waiting for a label, or waits for some. |

`<peer>` is a name from `list`, with or without the `peer:` prefix. For
`ask`, choose a row marked `session`. To exchange messages between two
command-line labels, use `send --from <label>` and read replies with
`wait --as <label>`. The built-in `send` command sends an ordinary message.
A session answering `ask` attaches an identifier that matches its reply to the question.

Pass `-` as `<text>` to read it from standard input. `send` and `ask` take
`--from <label>`, and `ask` and `wait` take `--timeout <seconds>`, which
defaults to 110.

### A worked example

List what's running:

```bash
onecode peers list
```

```text
peer:api-3f  session  idle  ~/code/api
peer:web-a1  session  busy  ~/code/web
```

Each row is the address, the kind (`session`, or `command line` for another
caller waiting for mail), the state, and the folder. Then ask one:

```bash
onecode peers ask api-3f "Which port does the dev server listen on?"
```

The command prints the session's answer and exits. In the session, the
message arrives from a sender named `cli-` plus four hex digits, a name made
for this one question. Use `--from review` and the sender is `review-` plus
four hex digits.

The receiving session treats the question like any other peer message: its
model works within that session's own mode and rules, and the answer is sent
back as described in [The automatic answer](#the-automatic-answer).

### Questions that take a long time

`ask` gives up after 110 seconds. The session may keep working, but an
answer that comes later is lost. For longer work, send the question with a
label of your choice, and wait for the reply under that label:

```bash
onecode peers send api-3f "Run the full test suite and report" --from tests
onecode peers wait --as tests --timeout 600
```

The model replies with `SendMessage` to `peer:tests`. A message sent this
way gets no automatic answer: the model has to send the reply itself.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Done. |
| 1 | Not sent: no such session, empty text, a message over the limit, a failed write, a label that can't be used, or a mistake in the command's arguments. |
| 2 | The session ended its turn without answering. |
| 3 | The session went away before it answered. |
| 4 | The session is holding mail for its user. The question is taken back. |
| 70 | The command itself failed. |
| 124 | Timed out. |
| 130 | Stopped by a signal. |

A question the session hadn't read when `ask` gave up, or was stopped, is
taken back from its inbox. Mail that arrives for an `ask` and isn't its
answer is printed on standard error.

### Another coding agent asking

Claude Code, or any tool that can run a shell command, uses the same command.
Its own permission prompt covers the shell call, and the One Code session
applies its own rules to the message. A good starting prompt for such a tool:

> To ask a running One Code session something, run `onecode peers list`, pick
> the session in the right folder, then run `onecode peers ask <name> "<question>"`.

## Turn it off

Run `/config` and switch **Peer messaging** off. The row takes effect at the
next start, like the other feature rows in [Configure One Code](configuration.md).
It writes `featuresOff` to `~/.onecode/settings.json`, and you can also set
the variable `ONECODE_FEATURES_OFF=peers`.

With the feature off, the session writes no record, so it doesn't appear in
`list`. It adds nothing to the `list_agents` and `SendMessage` descriptions,
and a `SendMessage` to a `peer:` address answers that peer messaging isn't
running in this session.

## Limits

- Same machine and same user only.
- A message is up to 256 KB, and a body over 10,000 bytes reaches the model
  as a preview and a file path.
- A session counts as live while its process exists and it has refreshed its
  record in the last 20 seconds. A session that's asleep or stuck drops out of
  the list until it refreshes.
- Delivery happens at most once. A session that quits right after claiming a
  message loses it.
- On Windows, two commands that wait on the same label at the same instant
  can both receive one message. A session reads only its own inbox, so this
  takes two `onecode peers wait` commands on one label, and the cost is a
  message shown twice.
- Any process under your account can write a message and claim any name.
  Such a process can already read your session files, so a message gives it
  nothing more, but it's one more reason to read the sender's name as a
  label.
