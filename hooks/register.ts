import type { Hook, Register } from 'claude-code'
import * as S from './schedule'
import { snapshot } from './snapshot'

// watchd: long-lived event watchers for a Claude Code session, with no
// 30-minute cap. A watch is a command; each line it prints on stdout is an
// event. Events are batched and handed to the model as a plugin prompt,
// which starts a turn once the session is idle (so it wakes a quiet one).
// A plugin prompt only ever lands between turns, so while a main-loop turn
// runs, events are held and handed to the model after each batch of tool
// calls instead (PostToolBatch additionalContext); what is left when the turn
// ends is submitted then. A long single tool call still holds them until it
// returns: nothing gets in mid-call.
//
// Watches come from <project root>/.claude/watchd.json, re-read every POLL_MS.
// The root is where the session started ($.session.root()): a `cd` in its
// shell never moves it, so neither the config nor the watches follow the
// shell around, at the first load or at a reload.
// An added watch starts, a removed one is stopped, a changed one restarts.
//   { "watches": [
//       { "name": "irc",    "argv": ["bash", "tools/tail-irc.sh"] },
//       { "name": "alarms", "command": "tail -n0 -F a.log | grep --line-buffered X" } ] }
// `command` runs under `bash -c`; `argv` runs as is, both in that same
// directory, so relative paths resolve there. No file, no watches.
//
// A watch that exits is reported and restarted after RESTART_MS. One that
// exits MAX_FAILS times in a row, each within STABLE_MS of its start, is given
// up, and that is reported too. The status line counts the watches, names
// those down, and gives the schedule's size and next time.
//
// The watches depend on the config alone. Their poll runs on its own timer,
// set before anything else is awaited, and the data folder and the schedule
// are set up beside them, never in their way: a step that fails, or never
// answers, costs the schedule and the state file, not the watches. A step
// that fails is a problem, by part: in the status line, /watchd and the state
// file while it lasts, and handed to the model as a `[watchd]` line when it
// starts and when it ends.
//
// Every child, and everything it forks, carries WATCHD=<name> and
// WATCHD_DIR=<project root> in its environment, so a script can tell watchd
// is on for its project (other sessions' watches carry other dirs):
//   grep -lsxzF "WATCHD_DIR=$PWD" /proc/[0-9]*/environ
// and WATCHD_STATE=<file>: the watches and the schedule as JSON (snapshot.ts),
// rewritten by a rename whenever they change, for a status page to show.
//
// With the config, the session also gets a durable schedule (schedule.ts): a
// tool, mcp__watchd__schedule, that adds prompts due at a time or on a cron,
// and a tick that hands each due one over as a `[schedule]` line. The board is
// a file per project under the plugin's data folder (CLAUDE_PLUGIN_DATA), so
// it survives /exit, crashes and reboots, and stays out of the project. One
// session per directory ticks it (a lease, beaten every tick: one that stops
// beating while its process lives is a dead watchd, scripts/watchd-check). A
// one-shot leaves the board only once its line reached the model: at least
// once, never lost.

type Watch = { name: string; argv?: string[]; command?: string; seen?: string[] | string }
type Held = { name: string; line: string; onTaken?: () => void }
type Entry = { key: string; stopped: boolean; child?: AsyncGenerator<unknown, unknown> }

const CONFIG = '.claude/watchd.json'
const POLL_MS = 5_000
const BATCH_MS = 200
const RESTART_MS = 30_000
const STABLE_MS = 600_000
const MAX_FAILS = 5

const keyOf = (w: Watch) => JSON.stringify([w.argv, w.command])
const isValid = (w: Watch) => typeof w?.name === 'string' &&
  (Array.isArray(w.argv) ? w.argv.length > 0 : typeof w?.command === 'string')
const said = (err: unknown) => err instanceof Error ? err.message : String(err)

type Dollar = Parameters<Hook<'session.start'>>[0]

// Lines waiting for the model, the main loop's running turn, and whether a
// submitted prompt has yet to start its turn (so no second one goes out).
let held: Held[] = []
// Called whenever `held` changes, so the state file says what waits (set by
// session.start to its export; a no-op before).
let heldChanged: () => void = () => {}
let turn: string | undefined
let submitted = false
let timer = false
// The session's directory, and each watch's `seen` command, from the config.
let home = ''
const seenOf = new Map<string, string[]>()
// The schedule, once the config is found: the tool's handler, and its line
// in /watchd.
let schedTool: ((input: Record<string, unknown>) => Promise<string>) | undefined
let schedInfo = ''
// The board as last read (every tick), for /watchd's list of tasks.
let schedBoard: { board: S.Board; tz: string } | undefined
let schedRelease: (() => Promise<void>) | undefined
const SCHED_TOOL = 'schedule'
const TICK_MS = 15_000
const SCHED_MATCH = new RegExp(`^mcp__watchd__${SCHED_TOOL}$`)

// What is failing now, part → error. `fail` and `ok` are set by session.start
// (they tell the model and redraw); until then they only record.
const problems = new Map<string, string>()
let fail: (part: string, err: unknown, tell?: boolean) => void = (part, err) => { problems.set(part, said(err)) }
let ok: (part: string, tell?: boolean) => void = part => { problems.delete(part) }

// Takes what is held: the lines, and the text the model reads.
function take(): { batch: Held[]; text: string } {
  const batch = held
  held = []
  heldChanged()
  return { batch, text: batch.map(h => `[${h.name}] ${h.line}`).join('\n') }
}

// Once a batch is in: runs the `seen` command of each watch with lines in it,
// those lines on its stdin (no prefix), so a watch can tell its source they
// reached the model, and the lines' own callbacks. Never before: a source told
// of a line that never got in has lost it.
function taken($: Dollar, batch: Held[]) {
  const byName = new Map<string, string[]>()
  for (const { name, line } of batch) byName.set(name, [...(byName.get(name) ?? []), line])
  for (const [name, lines] of byName) {
    const argv = seenOf.get(name)
    if (!argv) continue
    void (async () => {
      try {
        for await (const _ of $.process.spawn({ argv, cwd: home, input: lines.join('\n') + '\n' })) { /* drain */ }
        ok(`${name} seen`)
      } catch (err) {
        fail(`${name} seen`, err)
      }
    })()
  }
  for (const h of batch) {
    try { h.onTaken?.() } catch (err) { $.ui.log(`watchd ${h.name}: ${err}`, { to: 'debug' }) }
  }
}

// Submits what is held, unless a prompt of ours is still waiting for its turn.
// Never awaited, so a prompt the engine keeps queued can not stall the lines
// behind it. A failure is recorded, not told: telling is a submit too.
// A prompt that did not get in (refused with `{ drop }`: after a Stop the
// engine refuses plugin input until the person sends some; or failed) puts its
// lines back in front, and is not retried at once, which would loop for as
// long as the refusal lasts: the next line, turn or batch of tool calls takes
// them. 2026-12-13: four voice messages lost this way after an Esc.
function submit($: Dollar) {
  if (submitted || !held.length) return
  const { batch, text } = take()
  submitted = true
  let landed = false
  $.prompt.submit({ text })
    .then(r => {
      if (r.drop !== undefined) throw new Error(`refused: ${r.drop}`)
      landed = true
      ok('submit', false)
      taken($, batch)
    })
    .catch(err => {
      held = [...batch, ...held]
      heldChanged()
      fail('submit', err, false)
    })
    .finally(() => { submitted = false; if (landed) flush($) })
}

// Idle: submit what is held, one prompt per BATCH_MS.
function flush($: Dollar) {
  if (timer) return
  timer = true
  void (async () => {
    await $.clock.sleep(BATCH_MS)
    timer = false
    if (!turn) submit($)
  })().catch(() => { timer = false })
}

// What /watchd lists: per watch, its command, state and traffic.
type Info = { cmd: string; state: string; since: number; restarts: number; lines: number; last?: number; lastLine?: string }
const info = new Map<string, Info>()

const ago = (ms: number) => {
  const s = Math.round(ms / 1000)
  return s < 120 ? `${s}s` : s < 7200 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`
}

const DOT: Record<string, string> = { up: '🟢', restarting: '🟡', dead: '🔴' }
const md = (t: string) => t.replace(/[`*_\\]/g, c => '\\' + c)

// Markdown, as the command's output row draws it.
function report(now: number): string {
  // Markdown merges single newlines: a block per watch, hard breaks inside.
  const blocks = [`**watchd** \`${home}\` · turn **${turn ? 'running' : 'idle'}** · held **${held.length}**`]
  for (const [part, error] of problems) blocks.push(`⚠️ **${md(part)}** ${md(error)}`)
  for (const [name, i] of info) {
    const rows = [`${DOT[i.state] ?? '⚪'} **${name}** ${i.state} ${ago(now - i.since)} · ${i.lines} lines` +
      ` · last ${i.last ? ago(now - i.last) + ' ago' : '–'} · ${i.restarts} restarts${seenOf.has(name) ? ' · 👀 seen' : ''}`,
      `\`${i.cmd.replace(/`/g, "'")}\``]
    if (i.lastLine) rows.push(`↳ _${md(i.lastLine.length > 100 ? i.lastLine.slice(0, 100) + '…' : i.lastLine)}_`)
    blocks.push(rows.join('  \n'))
  }
  if (!info.size) blocks.push(`no watches (\`${CONFIG}\`)`)
  if (schedInfo) blocks.push(`⏰ **schedule** ${md(schedInfo)}`)
  for (const u of schedBoard ? S.upcoming(schedBoard.board, now, schedBoard.tz) : []) {
    const t = u.task
    const head = `${t.cron !== undefined ? '🔁' : '⏱'} **${md(u.when)}**` +
      (t.label ? ` ${md(t.label)}` : '') +
      (t.cron !== undefined ? ` · \`${t.cron}\`` : '') +
      (u.tz !== schedBoard!.tz ? ` ${u.tz}` : '') + ` · \`${t.id}\``
    const p = t.prompt.replace(/\n/g, ' ⏎ ')
    blocks.push(`${head}  \n↳ _${md(p.length > 100 ? p.slice(0, 100) + '…' : p)}_`)
  }
  return blocks.join('\n\n')
}

export const register: Register = on => {
  let started = false

  // Answered here, ahead of the permission check: the board is the session's
  // own, nothing outside it runs.
  on('tool.call', { tool: SCHED_MATCH }, async ($, e) => {
    if (!schedTool) {
      const why = problems.get('data folder') ?? problems.get('schedule')
      return { deny: why ? `watchd: the schedule did not start: ${why}` : `watchd: no ${home}/${CONFIG}, so no schedule` }
    }
    try {
      const text: string = await schedTool(e as unknown as Record<string, unknown>)
      return { result: text } as { result: never }
    } catch (err) {
      return { deny: `schedule: ${said(err)}` }
    }
  })

  on('session.end', async ($, e, next) => {
    if (e.reason !== 'clear') await schedRelease?.().catch(() => undefined)
    return next(e)
  })

  on('command.run', { command: 'watchd' }, async $ => ({ text: report(await $.clock.now()), isTextDisplayOnly: true }))

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) { turn = e.turnId; submitted = false }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    // Submitted here and now, not after a batch delay: the engine may start
    // its next queued prompt at once, and a prompt sent after that start
    // waits behind the whole new turn.
    if (e.agentId === undefined) { turn = undefined; submit($) }
    return result
  })

  // Between tool calls of the main loop's turn: what arrived meanwhile goes in.
  // A batch is also proof a turn runs, for a module loaded after its start.
  on('classic.PostToolBatch', async ($, e, next) => {
    const result = await next(e)
    if (e.agent_id !== undefined) return result
    turn ??= 'running'
    if (!held.length) return result
    try {
      const { batch, text } = take()
      taken($, batch)
      return { ...result, additionalContext: [...(result.additionalContext ?? []), text] }
    } catch (err) {
      $.ui.log(`watchd: handing lines over failed: ${err}`, { to: 'debug' })
      return result
    }
  })

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    if (started) return result
    started = true

    // The project root, not e.cwd: e.cwd is where the session's shell stands
    // now, and at a reload that is wherever its last `cd` left it. A reload
    // there read the config of another directory, found none, and started
    // nothing; the root is where the session started, whatever its shell did.
    const dir = await $.session.root()
    home = dir
    const config = `${dir}/${CONFIG}`

    const entries = new Map<string, Entry>()
    const states = new Map<string, 'up' | 'restarting' | 'dead'>()

    const emit = (name: string, line: string, onTaken?: () => void) => {
      held.push({ name, line, onTaken })
      flush($)
    }

    // A part that fails says so once, as it starts failing and as it stops;
    // failing the same way again says nothing new. `tell: false` records it
    // without a line (a failing submit can not carry its own news).
    fail = (part, err, tell = true) => {
      const error = said(err)
      $.ui.log(`watchd ${part}: ${error}`, { to: 'debug' })
      if (problems.get(part) === error) return
      problems.set(part, error)
      if (tell) emit('watchd', `${part}: ${error}`)
      showStatus()
    }
    ok = (part, tell = true) => {
      if (!problems.delete(part)) return
      if (tell) emit('watchd', `${part}: works again`)
      showStatus()
    }

    // The engine already prefixes the plugin's name: `6 watches · ⏰ 2, next
    // Mon 09:00`, or `5/6 watches, gmail down · ...`, `⚠ schedule` last.
    let schedStatus = ''
    const showStatus = () => {
      const parts: string[] = []
      if (states.size) {
        const down = [...states].filter(([, s]) => s !== 'up').map(([n]) => n)
        const n = `${states.size} watch${states.size === 1 ? '' : 'es'}`
        parts.push(down.length ? `${states.size - down.length}/${n}, ${down.join(' ')} down` : n)
      }
      if (schedStatus) parts.push(schedStatus)
      if (problems.size) parts.push(`⚠ ${[...problems.keys()].join(', ')}`)
      $.ui.status(parts.length ? parts.join(' · ') : undefined)
      exportState()
    }

    // The snapshot (snapshot.ts) to its file whenever it changes: written
    // beside it, then renamed over it, so a reader never sees half of one.
    // One write at a time; what changes meanwhile goes in the next.
    let stateFile: string | undefined
    let pid: number | undefined
    let tmp = ''
    let exported = ''
    let exporting = false
    let stale = false
    const exportState = () => {
      if (!stateFile) return
      stale = true
      if (exporting) return
      exporting = true
      const file = stateFile
      void (async () => {
        try {
          while (stale) {
            stale = false
            const text = JSON.stringify(snapshot(dir, pid, info, schedBoard?.board, await $.clock.now(),
              schedBoard?.tz ?? S.systemTz(), problems, held)) + '\n'
            if (text === exported) continue
            await $.fs.write(tmp, text)
            const { exitCode, stderr } = await $.process.run(['mv', '-f', '--', tmp, file])
            if (exitCode !== 0) throw new Error(`mv: ${stderr.trim()}`)
            exported = text
          }
          exporting = false
          ok('state file')
        } catch (err) {
          exporting = false
          fail('state file', `writing ${file}: ${said(err)}`)
        }
      })()
    }
    heldChanged = exportState

    // A loop left behind by a stop must not touch the state of its successor.
    const setState = (name: string, entry: Entry, s: 'up' | 'restarting' | 'dead') => {
      if (entries.get(name) !== entry) return
      states.set(name, s)
      const i = info.get(name)
      if (i) i.state = s
      showStatus()
    }

    // The plugin's data folder, which holds the board and the state file:
    // asked for once, the first time a config is there, and it never fails
    // the caller (a failure is a problem, and the answer undefined).
    let data: Promise<Record<string, string> | undefined> | undefined
    const dataFolder = () => data ??= (async () => {
      try {
        const env = await $.process.hookEnv()
        if (!env.CLAUDE_PLUGIN_DATA) throw new Error('no CLAUDE_PLUGIN_DATA')
        pid = Number(env.CLAUDE_PID) || undefined
        stateFile = `${env.CLAUDE_PLUGIN_DATA}/state/${S.slug(dir)}.json`
        tmp = `${stateFile}.${pid ?? S.newId()}.tmp`  // two sessions in one directory: each its own
        ok('data folder')
        if (lastText !== undefined) exportState()  // late: the watches are up already
        return env
      } catch (err) {
        fail('data folder', err)
        return undefined
      }
    })()

    // The schedule board of this directory. Every change is read, changed and
    // written under `serial`, so the tick and the tool never interleave here;
    // another session in the same directory only adds and removes tasks (the
    // lease keeps its tick quiet), a narrow window this accepts.
    const startSchedule = async () => {
      const env = await dataFolder()
      if (!env) {
        schedInfo = 'not started: no data folder'
        return
      }
      const file = `${env.CLAUDE_PLUGIN_DATA}/schedule/${S.slug(dir)}.json`
      // The process, not the session: a /clear changes the session id, a
      // reload of this module starts over, the process stays.
      const owner = `pid ${env.CLAUDE_PID || S.newId()}`
      const tz = S.systemTz()
      const inflight = new Set<string>()
      let chain: Promise<unknown> = Promise.resolve()
      const serial = <T>(fn: () => Promise<T>): Promise<T> => {
        const p = chain.then(fn)
        chain = p.catch(() => undefined)
        return p
      }
      const load = async (): Promise<S.Board> =>
        (await $.fs.exists(file)) ? S.parseBoard((await $.fs.read(file)) as string) : S.emptyBoard()
      const save = (b: S.Board) => $.fs.write(file, JSON.stringify(b, null, 1) + '\n')
      let lastStatus = ''
      const describe = (b: S.Board, now: number) => {
        schedBoard = { board: b, tz }
        const cron = b.tasks.filter(t => t.cron !== undefined).length
        const mine = !b.lease || b.lease.owner === owner || now - b.lease.beat >= S.LEASE_MS
        const soon = S.nextDue(b, now, tz)
        schedInfo = `${b.tasks.length} tasks (${cron} cron, ${b.tasks.length - cron} at)` +
          `${soon ? ` · next ${soon}` : ''} · ${mine ? 'ticked here' : 'ticked by another session'} · ${file}`
        schedStatus = b.tasks.length ? `⏰ ${b.tasks.length}${soon ? `, next ${soon}` : ''}` : ''
        if (schedStatus !== lastStatus) { lastStatus = schedStatus; showStatus() } else exportState()
      }

      // A one-shot leaves the board once its line is in front of the model.
      const delivered = (id: string) => void serial(async () => {
        const b = await load()
        b.tasks = b.tasks.filter(t => t.id !== id)
        await save(b)
        inflight.delete(id)
        describe(b, await $.clock.now())
      }).catch(err => fail('board', `removing ${id} from ${file}: ${said(err)}`))

      // A tick that fails is a problem until one goes through.
      const tick = () => serial(async () => {
        const now = await $.clock.now()
        let b: S.Board
        try {
          b = await load()
        } catch (err) {
          schedInfo = `unreadable board \`${file}\`: ${err}`
          schedBoard = undefined
          throw new Error(`unreadable ${file}: ${said(err)}`)
        }
        if (b.lease && b.lease.owner !== owner && now - b.lease.beat < S.LEASE_MS) {
          describe(b, now)
          return ok('board')
        }
        b.lease = { owner, beat: now }
        const fires = S.due(b, now, inflight, tz)
        await save(b)
        describe(b, now)
        ok('board')
        for (const f of fires) {
          if (f.oneShot) inflight.add(f.id)
          emit('schedule', f.text, f.oneShot ? () => delivered(f.id) : undefined)
        }
      }).catch(err => fail('board', err))

      schedTool = async input => {
        const str = (k: string) => typeof input[k] === 'string' && (input[k] as string).trim() ? (input[k] as string).trim() : undefined
        const action = str('action')
        const now = await $.clock.now()
        const ttz = str('tz') ? S.checkTz(str('tz')!) : undefined
        if (action === 'list') return serial(async () => S.listing(await load(), now, tz))
        if (action === 'rm') {
          const id = str('id')
          if (!id) throw new Error('rm needs id')
          return serial(async () => {
            const b = await load()
            if (!b.tasks.some(t => t.id === id)) throw new Error(`no task ${id}`)
            b.tasks = b.tasks.filter(t => t.id !== id)
            delete b.cronFired[id]
            await save(b)
            describe(b, now)
            return `removed ${id}`
          })
        }
        if (action !== 'at' && action !== 'cron') throw new Error('action is at, cron, rm or list')
        const prompt = str('prompt')
        if (!prompt) throw new Error(`${action} needs prompt`)
        const task: S.Task = { id: S.newId(), prompt, created: now }
        const label = str('label')
        if (label) task.label = label
        if (ttz) task.tz = ttz
        let verdict: string
        if (action === 'at') {
          const when = str('when')
          if (!when) throw new Error('at needs when')
          task.at = S.parseWhen(when, now, ttz ?? tz)
          verdict = task.at <= now ? 'added, in the past: fires at the next tick' : 'added'
        } else {
          const cron = str('cron')
          if (!cron) throw new Error('cron needs cron')
          const c = S.parseCron(cron)
          task.cron = cron
          const upcoming = S.nextCron(c, now, ttz ?? tz)
          verdict = upcoming === undefined ? 'added, but it matches no minute within a year' : 'added'
        }
        await serial(async () => {
          const b = await load()
          b.tasks.push(task)
          await save(b)
          describe(b, now)
        })
        return `${verdict}\n${S.listing({ tasks: [task], cronFired: {} }, now, tz)}`
      }

      // The tick runs from here on whatever the registration does: the board
      // is the schedule, the tool only the model's way in.
      void tick()
      $.clock.every(TICK_MS, () => { void tick() })
      // On the way out the lease goes, so the next session ticks at once.
      schedRelease = () => serial(async () => {
        const b = await load()
        if (b.lease?.owner !== owner) return
        delete b.lease
        await save(b)
      })
      await $.tool.register({
        name: SCHED_TOOL,
        isDeferred: false,
        description:
          'Durable schedule (watchd): a prompt that comes back to you as a line `[schedule] <id> (<label>): <prompt>` ' +
          'at a given time or on a cron. Kept in a file, so it survives /exit, crashes and reboots, unlike CronCreate: ' +
          'use this for anything promised for later ("tomorrow at 9", "every Monday"). Write the prompt as the ' +
          'self-contained instruction your future self needs. ' +
          'action=at: `when` ("+90m", "+2h", "+1d", "2026-12-03T09:00+01:00", or "2026-12-03 09:00" read as wall clock in tz), `prompt`, optional `label`, `tz`. ' +
          'action=cron: `cron` (5 fields: minute hour day-of-month month day-of-week, wall clock in tz), `prompt`, optional `label`, `tz`. ' +
          `action=rm: \`id\`. action=list: every task with its next time. tz is an IANA name, default ${tz}. ` +
          'A one-shot leaves the board once delivered; one due while no session ran comes LATE when the next starts. ' +
          'A recurring one fires once per match, a missed one is not replayed beyond 10 minutes.',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['at', 'cron', 'rm', 'list'] },
            when: { type: 'string' },
            cron: { type: 'string' },
            prompt: { type: 'string' },
            label: { type: 'string', description: 'a short name for the task' },
            tz: { type: 'string', description: `IANA time zone, default ${tz}` },
            id: { type: 'string' },
          },
          required: ['action'],
        },
      }).then(() => ok('schedule tool'), err => fail('schedule tool', err))
    }
    let scheduling: Promise<void> | undefined

    const run = async (w: Watch, entry: Entry) => {
      const argv = w.argv ?? ['bash', '-c', w.command as string]
      let fails = 0
      while (!entry.stopped) {
        const startedAt = await $.clock.now()
        const i = info.get(w.name)
        if (i && entries.get(w.name) === entry) i.since = startedAt
        setState(w.name, entry, 'up')
        let partial = ''
        let how: string
        try {
          const child = $.process.spawn({ argv, cwd: dir,
            env: { WATCHD: w.name, WATCHD_DIR: dir, ...(stateFile ? { WATCHD_STATE: stateFile } : {}) } })
          entry.child = child
          for await (const { stream, text } of child) {
            if (stream === 'stderr') {
              $.ui.log(`watchd ${w.name}: ${text}`, { to: 'debug' })
              continue
            }
            const lines = (partial + text).split('\n')
            partial = lines.pop() ?? ''
            for (const line of lines) {
              if (!line.trim()) continue
              if (i && entries.get(w.name) === entry) { i.lines++; i.last = await $.clock.now(); i.lastLine = line }
              emit(w.name, line)
            }
            exportState()
          }
          const { code, signal } = await child.result
          how = signal ? `signal ${signal}` : `code ${code}`
        } catch (err) {
          how = `failed: ${err}`
        }
        if (entry.stopped) return
        if (partial.trim()) emit(w.name, partial)
        const ended = await $.clock.now()
        fails = ended - startedAt > STABLE_MS ? 1 : fails + 1
        const dead = fails >= MAX_FAILS
        if (i && entries.get(w.name) === entry) { i.restarts++; i.since = ended }
        setState(w.name, entry, dead ? 'dead' : 'restarting')
        emit('watchd', `${w.name} exited (${how}); ` +
          (dead ? `given up after ${fails} quick exits` : `restarting in ${RESTART_MS / 1000}s`))
        if (dead) return
        await $.clock.sleep(RESTART_MS)
      }
    }

    // Reads the config and starts, stops and restarts the watches. It awaits
    // the config's file alone: the schedule is set going from here, never
    // waited for, so `busy` never outlives a read.
    let lastText: string | undefined
    let busy = false
    const reconcile = async () => {
      if (busy) return
      busy = true
      try {
        let text: string
        try {
          text = (await $.fs.exists(config)) ? ((await $.fs.read(config)) as string) : ''
        } catch (err) {
          fail(`reading ${CONFIG}`, `${config}: ${said(err)}`)
          return
        }
        ok(`reading ${CONFIG}`)
        // A config, and the data folder not asked for yet: ask, and look again
        // once it answers, so the first watches carry WATCHD_STATE. Not
        // awaited: should it never answer, the next poll goes on without it.
        if (text && !data) {
          void dataFolder().then(() => reconcile())
          return
        }
        if (text) scheduling ??= startSchedule().catch(err => {
          schedInfo = `failed to start: ${said(err)}`
          fail('schedule', err)
        })
        if (text === lastText) return
        lastText = text
        let watches: Watch[] = []
        try {
          if (text) watches = JSON.parse(text).watches ?? []
        } catch (err) {
          fail(CONFIG, `not valid JSON, watches left as they were: ${said(err)}`)
          return
        }
        ok(CONFIG)
        const want = new Map<string, Watch>()
        for (const w of watches) {
          if (isValid(w)) want.set(w.name, w)
          else emit('watchd', `${CONFIG}: skipped invalid watch ${JSON.stringify(w)}`)
        }
        seenOf.clear()
        for (const [name, w] of want) {
          if (Array.isArray(w.seen) && w.seen.length) seenOf.set(name, w.seen)
          else if (typeof w.seen === 'string') seenOf.set(name, ['bash', '-c', w.seen])
        }
        for (const [name, entry] of entries) {
          const w = want.get(name)
          if (w && keyOf(w) === entry.key) continue
          entry.stopped = true
          void entry.child?.return(undefined) // kills the child
          entries.delete(name)
          states.delete(name)
          info.delete(name)
          if (!w) emit('watchd', `${name} stopped (removed from ${CONFIG})`)
        }
        for (const [name, w] of want) {
          if (entries.has(name)) continue
          const entry: Entry = { key: keyOf(w), stopped: false }
          entries.set(name, entry)
          info.set(name, { cmd: w.command ?? (w.argv ?? []).join(' '), state: 'up', since: 0, restarts: 0, lines: 0 })
          void run(w, entry)
        }
        showStatus()
      } finally {
        busy = false
      }
    }

    // The poll first, before anything is awaited: from here on the watches
    // follow the config whatever the steps below do. The command goes out
    // with it: /watchd is how a person sees what the rest is waiting on.
    $.clock.every(POLL_MS, () => { void reconcile() })
    const command = $.command.register({ name: 'watchd', description: 'List the watches: state, uptime, lines, last line, command' })
      .catch(err => fail('/watchd command', err))
    // With a config, the data folder before the first look, so the first
    // watches carry WATCHD_STATE. Should it never answer, the poll above
    // starts them without it.
    if (await $.fs.exists(config).catch(() => false)) await dataFolder()
    await reconcile()
    // The schedule's tool and the command, so both are there from the
    // session's first turn; neither holds up a watch.
    await scheduling
    await command
    return result
  })
}
