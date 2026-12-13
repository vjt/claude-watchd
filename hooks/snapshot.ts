// The session's watches and schedule as one JSON object, for a reader outside
// the session (a status page, a dashboard): what /watchd lists, less each
// watch's command and the words of its lines. register.ts writes it to a file
// whenever it changes, by a rename, and hands its path to every watch as
// WATCHD_STATE.
//
// Pure: register.ts owns the file and the clock.

import * as S from './schedule'

export type WatchInfo = {
  state: string     // up | restarting | dead
  since: number     // when it entered that state, epoch ms
  restarts: number
  lines: number     // lines handed on since it was configured
  last?: number     // when the last one came, epoch ms
}

export type Snapshot = {
  dir: string
  pid?: number      // the session's process: gone, and so are the watches
  tz: string        // the system's, the zone of a task that names none
  watches: ({ name: string } & WatchInfo)[]
  tasks: {
    id: string
    label?: string
    kind: 'at' | 'cron'
    cron?: string
    tz: string
    next?: number   // epoch ms; absent for a cron that matches nothing within a year
    prompt: string
  }[]
  problems?: Record<string, string>  // what fails now, part → error; absent when nothing does
  held?: Record<string, number>      // lines waiting for the model, by watch; absent when none
}

// The watches in the config's order, the tasks soonest first.
export function snapshot(dir: string, pid: number | undefined, watches: Iterable<[string, WatchInfo]>,
  board: S.Board | undefined, now: number, tz: string, problems: Iterable<[string, string]> = [],
  held: Iterable<{ name: string }> = []): Snapshot {
  const out: Snapshot = { dir, ...(pid !== undefined ? { pid } : {}), tz, watches: [], tasks: [] }
  for (const [name, i] of watches)
    out.watches.push({ name, state: i.state, since: i.since, restarts: i.restarts, lines: i.lines,
      ...(i.last !== undefined ? { last: i.last } : {}) })
  for (const { task: t, next, tz: z } of board ? S.upcoming(board, now, tz) : [])
    out.tasks.push({ id: t.id, ...(t.label ? { label: t.label } : {}),
      ...(t.cron !== undefined ? { kind: 'cron' as const, cron: t.cron } : { kind: 'at' as const }),
      tz: z, ...(next !== undefined ? { next } : {}), prompt: t.prompt })
  const failing = Object.fromEntries(problems)
  if (Object.keys(failing).length) out.problems = failing
  const waiting: Record<string, number> = {}
  for (const { name } of held) waiting[name] = (waiting[name] ?? 0) + 1
  if (Object.keys(waiting).length) out.held = waiting
  return out
}
