# watchd

![watchd](assets/cover.jpg)

A Claude Code mod that keeps event watchers running for the whole life of a
session. Each watch is a command; every line it prints on stdout reaches the
model as an event: it wakes the session when idle, and gets in between tool
calls when a turn is running.

```mermaid
graph LR
    w1[tail -F bot.log] --> watchd
    w2[alarm script] --> watchd
    watchd -->|idle: a prompt, starts a turn| model[the model]
    watchd -->|busy: hook context after each tool batch| model
    watchd -.->|seen: the lines it delivered, on stdin| ack[ack command]
```

It replaces the built-in `Monitor` tool for long-running watches. `Monitor`
caps every watch at 30 minutes, so a session that tails logs all day re-arms
each watch twice an hour, spending a turn each time for nothing. watchd has no
cap: a watch runs until the session ends, it exits, or you remove it.

## Install

At the prompt of a Claude Code session:

```
/plugin install watchd --marketplace vjt/claude-watchd
```

Answer `y` to add the marketplace, pick a scope (user: every session from now
on), and it is active right away. From a shell, the same:

```bash
claude plugin install watchd --marketplace vjt/claude-watchd
```

Then ask the session to watch something (below): it starts listening within
five seconds. The mod does nothing in a project without a
`.claude/watchd.json`, so it is safe to install everywhere.

**From a checkout**, to hack on it: `claude --plugin-dir /path/to/claude-watchd`
for one session, or for every session the `env` block of
`~/.claude/settings.json`; edits reload at the end of each session's turn.

```json
{ "env": { "CLAUDE_CODE_PLUGIN_DIRS": "/path/to/claude-watchd" } }
```

## Configure

Ask for it. The plugin ships a skill, `watchd:watch`, so in any session:

> watch the nginx error log and tell me about 5xx
>
> stop watching nginx
>
> what are you watching?

Claude writes the entry, tries the command by hand, checks that it started,
and keeps it quiet, flushed and replay-free (the rules below). The file it
edits is `.claude/watchd.json` in the session's project root, the directory the
session started in (a `cd` in its shell does not move it), and you can of
course write it yourself:

```json
{
  "watches": [
    { "name": "bot",    "argv": ["bash", "tools/tail-bot-events.sh"] },
    { "name": "alarms", "command": "tail -n0 -F ~/alarms.log | grep --line-buffered -v '^$'" }
  ]
}
```

- `argv` runs as is; `command` runs under `bash -c`.
- Relative paths resolve against the project root.
- The file is re-read every 5 seconds: add an entry and it starts, remove it and
  it stops, change it and it restarts. No restart of the session needed, so a
  temporary watch is one edit away.

Filter in the command, not in the model: every line printed is a turn. Flush
per line (`grep --line-buffered`, `awk` with `fflush()`, `stdbuf -oL`), or
events sit in a pipe buffer.

## What the model sees

On an idle session, lines are batched (200 ms) and submitted as a plugin
prompt, one turn per batch, prefixed with the watch name:

```
[bot] MSG FROM=alice BODY=hello
[alarms] disk 91% on /srv
```

Claude Code starts a plugin prompt only once the session is idle, so lines that
arrive while a turn runs are held and handed to the model after each batch of
tool calls, as hook context (PostToolBatch), without interrupting the turn.
Whatever is still held when the turn ends is submitted then. A single long tool
call (a blocking hook, a long foreground command) holds them until it returns.

A watch may name a `seen` command (`argv` list, or a string for `bash -c`): it
runs whenever that watch's lines are handed to the model, with those lines,
unprefixed, on its stdin. Use it to tell the source they were read (claude-tgbot
puts a 👀 on the Telegram messages):

```json
{ "name": "tg", "command": "tail -F -n0 bot.stdout.log",
  "seen": ["python3", "/path/to/claude-tgbot/hooks/turn.py", "--seen", "/path/to/consumer"] }
```

## Schedule

In a project with a `.claude/watchd.json`, the session also gets a tool,
`mcp__watchd__schedule`: prompts that come back to the model as
`[schedule] <id> (<label>): <prompt>` lines, once at a time or on a cron.

> remind me tomorrow at 9 to renew the certificate
>
> every Monday at 9, check the backups

Unlike `CronCreate`, which dies with the process, the board is a file
(`$CLAUDE_PLUGIN_DATA/schedule/<project>.json`, one per directory, outside the
project), so `/exit`, a crash or a reboot loses nothing: a one-shot that came
due while no session ran arrives `LATE` when the next one starts, and leaves
the board only once its line has reached the model. A recurring task fires
once per match; one missed by more than 10 minutes is not replayed.

- `at`: `when` is `+90m`, `+2h`, `+1d`, an ISO time with its offset, or
  `2026-12-03 09:00` read in `tz`.
- `cron`: 5 fields, wall clock in `tz` (an IANA name; default the system's).
- `rm` by id; `list` shows every task with its next time.

Two sessions in one directory: one ticks the board (a lease, released on exit),
both can add and remove tasks.

## Listing the watches

`/watchd` lists each watch: state and for how long, lines delivered, when the
last one came and what it said, restarts, whether it has a `seen` command, and
the command itself; on top, whether a turn runs and how many lines are held.
Below, the schedule: every task, soonest first, with its next time (in its own
zone, named when not the system's), label, cron, id and the start of its prompt.

```
watchd /home/me/project · turn idle · held 0

🟢 bot up 2h · 41 lines · last 3m ago · 0 restarts · 👀 seen
tail -F -n0 bot.stdout.log | grep --line-buffered '^MSG '
↳ MSG 1234 5678 "hello" user=alice

🟡 alarms restarting 12s · 0 lines · last – · 1 restarts
bash tools/alarms.sh

⏰ schedule 2 tasks (1 cron, 1 at) · next Mon 09:00 backups · ticked here · …

🔁 Mon 09:00 backups · 0 9 * * 1 · 3f9a0c12
↳ check the backups

⏱ 12-14 10:00 certificate Europe/Rome · 8b21d4e7
↳ renew the certificate
```

## Failures

- A watch that exits is reported (`[watchd] bot exited (code 1); restarting in 30s`)
  and restarted after 30 seconds.
- Five exits in a row, each within 10 minutes of starting, and it is given up,
  which is reported too.
- An unreadable or invalid `watchd.json` is reported, and the running watches
  are left as they were.
- The watches depend on the config alone. The data folder, the schedule's
  tool and the board are set up beside them: one that fails, or never
  answers, costs the schedule or the state file, never a watch.
- Anything else that fails (the data folder, the schedule's tool, the board,
  the state file, a watch's `seen` command) is a problem until it works again:
  `⚠ <part>` in the status line, a line in `/watchd`, an entry under
  `problems` in the state file, and a `[watchd] <part>: <error>` line to the
  model when it starts, `[watchd] <part>: works again` when it ends. The same
  failure again says nothing new.
- A prompt the engine refuses (`{ drop }`, as after an Esc) or fails to take
  keeps its lines: they go back in front, a `submit` problem says why, and the
  next line, turn or batch of tool calls takes them. Nothing retries in a
  loop, and a watch's `seen` runs only once its lines are in.
- The status line reads `3 watches · ⏰ 2, next Mon 09:00 backups`, or
  `2/3 watches, alarms down · ⚠ board`.
- stderr of a watch goes to the debug log (`claude --debug`), not to the model.

## Telling watchd is on

Every child, and everything it forks, carries `WATCHD=<name>` and
`WATCHD_DIR=<project root>` in its environment. A startup script
that would otherwise attach `Monitor`s checks for its own project, since other
sessions' watches carry their own directory:

```bash
grep -lsxzF "WATCHD_DIR=$PWD" /proc/[0-9]*/environ | wc -l
```

## The state file

For a page or a script that shows the session from outside, the watches and
the schedule are also a file, `$CLAUDE_PLUGIN_DATA/state/<project>.json`, and
every child gets its path as `WATCHD_STATE`. It is rewritten whenever
something in it changes (a state, a line, a task), always by a rename, so a
reader never sees half of it:

```json
{
  "dir": "/home/me/project", "pid": 4242, "tz": "Europe/Rome",
  "watches": [
    { "name": "bot", "state": "up", "since": 1796554957288, "restarts": 0, "lines": 41, "last": 1796554900000 },
    { "name": "alarms", "state": "restarting", "since": 1796555012000, "restarts": 1, "lines": 0 }
  ],
  "tasks": [
    { "id": "3f9a0c12", "label": "backups", "kind": "cron", "cron": "0 9 * * 1",
      "tz": "Europe/Rome", "next": 1796972400000, "prompt": "check the backups" }
  ]
}
```

- Times are epoch milliseconds. `since` is when the watch entered its state
  (`up`, `restarting`, `dead`); `lines` counts what it handed on since this
  session (or a reload of the mod) started it, `last` is when the last came.
- The tasks are soonest first; `next` is missing for a cron that matches
  nothing within a year.
- No command and none of the lines' words; the prompts are there, as on the
  board.
- `pid` is the session's: when it is gone, so are the watches. With two
  sessions in one directory, the last to write wins.
- `problems`, there only while something fails: part → error, as above
  (`{ "board": "unreadable …" }`).
- `held`, there only while lines wait for the model: watch → how many
  (`{ "voce": 2 }`). With `problems.submit` reading `refused: the session was
  stopped and nobody has sent input since`, they wait on an Esc: the engine
  takes no plugin prompt until the person sends input, and nothing in a
  plugin gets past that (measured 2026-12-13, `asUser` too). A page can show
  it and let the person restore the session.

## Telling watchd is dead

The state file is written on change, so it cannot say that nothing changes
because nothing runs. The board's lease can: the session that ticks a board
beats its lease every 15 seconds, and the lease names its process. A lease
whose process still runs, but whose beat is 90 seconds old (`LEASE_MS`) or
more, is a watchd that stopped inside a live session. `scripts/watchd-check`
reads every board in the data folder and says so, one line each, with the
number of processes that carry the directory as `WATCHD_DIR`; it exits 1 when
one is dead:

```
ok   /home/me/project: pid 4242, beat 3s ago; 9 watch processes
DEAD /home/me/other: pid 4343, beat 5309s ago; 0 watch processes
gone /home/me/old: pid 4444, beat 86000s ago
```

`gone` is a session that ended without releasing its lease (a crash, a kill):
the next one in that directory takes it.

## Known gaps

- **Nothing gets in during a single tool call.** A blocking hook or a long
  foreground command holds the lines until it returns; the model could not
  read them before that anyway.
- **watchd tracks the turn itself.** Claude Code has no call that says whether
  a turn is running, a plugin prompt starts only once the session is idle, a
  queued one cannot be taken back, and a session cannot message itself. So
  watchd follows `turn.start` / `turn.complete`. When the mod reloads (it does
  only when its files change, at the end of each session's turn), a line that
  arrives before the new turn's first tool batch can still be queued behind
  that turn.
- **A reload restarts every watch.** The old copy's children are stopped and
  the new copy starts its own; lines it held for the model at that moment are
  lost.
- `/clear` does not run `session.start` again; the watches outlive it.

## License

MIT
