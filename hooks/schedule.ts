// The schedule board: prompts due at a time (`at`) or on a cron (`cron`),
// fired as `[schedule]` lines like any watch's. It is a file, not the
// session's memory: CronCreate jobs die with /exit, a crash or a reboot,
// and with them every "tomorrow at 9". A one-shot that came due while no
// session ran fires when the next one starts.
//
// Pure functions only: register.ts owns the file, the clock and the lines.

export type Task = {
  id: string
  prompt: string
  label?: string
  created: number
  at?: number      // one-shot: epoch ms
  cron?: string    // recurring: 5 fields, wall clock in `tz`
  tz?: string
}

export type Board = {
  tasks: Task[]
  tick?: number                    // last minute evaluated, epoch ms
  cronFired: Record<string, number> // cron id → last minute it fired
  lease?: { owner: string; beat: number }
}

export type Fire = { id: string; text: string; oneShot: boolean }

export const MINUTE = 60_000
export const CATCHUP_MS = 10 * MINUTE  // a recurring task does not replay a whole downtime
export const LATE_MS = 5 * MINUTE
export const LEASE_MS = 90_000          // one session per directory ticks the board

export const emptyBoard = (): Board => ({ tasks: [], cronFired: {} })

export function parseBoard(text: string): Board {
  const b = JSON.parse(text) as Partial<Board>
  if (!Array.isArray(b.tasks)) throw new Error('no tasks array')
  return { tasks: b.tasks, tick: b.tick, cronFired: b.cronFired ?? {}, lease: b.lease }
}

// ---- time zones ----------------------------------------------------------

export const systemTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

export function checkTz(tz: string): string {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }) } catch { throw new Error(`unknown time zone ${tz}`) }
  return tz
}

type Wall = { y: number; mo: number; d: number; h: number; mi: number; dow: number }
const DOW: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
const fmts = new Map<string, Intl.DateTimeFormat>()

export function wall(t: number, tz: string): Wall {
  let f = fmts.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', weekday: 'short',
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
    })
    fmts.set(tz, f)
  }
  const p: Record<string, string> = {}
  for (const { type, value } of f.formatToParts(t)) p[type] = value
  return { y: +p.year!, mo: +p.month!, d: +p.day!, h: +p.hour! % 24, mi: +p.minute!, dow: DOW[p.weekday!] ?? 0 }
}

// Epoch ms of a wall-clock time in `tz` (the later one, in a DST overlap).
export function fromWall(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  const asUtc = Date.UTC(y, mo - 1, d, h, mi)
  let t = asUtc
  for (let i = 0; i < 3; i++) {
    const w = wall(t, tz)
    const off = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi) - t
    t = asUtc - off
  }
  return t
}

// ---- when ------------------------------------------------------------------

const REL = /^\+\s*(\d+)\s*(m|min|h|d)$/i
const ABS = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::\d{2})?$/
const ZONED = /(Z|[+-]\d{2}:?\d{2})$/i

// "+90m", "+2h", "+1d"; ISO 8601 with Z or an offset; or "YYYY-MM-DD HH:MM"
// read as wall clock in `tz`.
export function parseWhen(s: string, now: number, tz: string): number {
  const v = s.trim()
  const r = REL.exec(v)
  if (r) {
    const n = Number(r[1])
    const unit = r[2]!.toLowerCase()
    return now + n * (unit === 'd' ? 86_400_000 : unit === 'h' ? 3_600_000 : MINUTE)
  }
  if (ZONED.test(v)) {
    const t = Date.parse(v.replace(' ', 'T'))
    if (Number.isFinite(t)) return t
  }
  const a = ABS.exec(v)
  if (a) return fromWall(+a[1]!, +a[2]!, +a[3]!, +a[4]!, +a[5]!, tz)
  throw new Error(`cannot read "${s}": use +90m / +2h / +1d, 2026-12-03T09:00+01:00, or "2026-12-03 09:00" (wall clock in tz)`)
}

// ---- cron ------------------------------------------------------------------

type Field = { min: number; max: number }
const FIELDS: Field[] = [{ min: 0, max: 59 }, { min: 0, max: 23 }, { min: 1, max: 31 }, { min: 1, max: 12 }, { min: 0, max: 7 }]

function fieldSet(spec: string, { min, max }: Field): Set<number> {
  const out = new Set<number>()
  for (const part of spec.split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part)
    if (!m) throw new Error(`bad cron field "${spec}"`)
    const step = m[2] ? Number(m[2]) : 1
    let lo: number, hi: number
    if (m[1] === '*') { lo = min; hi = max }
    else if (m[1]!.includes('-')) [lo, hi] = m[1]!.split('-').map(Number) as [number, number]
    else { lo = Number(m[1]); hi = m[2] ? max : lo }
    if (step < 1 || lo < min || hi > max || lo > hi) throw new Error(`cron field "${spec}" out of ${min}-${max}`)
    for (let v = lo; v <= hi; v += step) out.add(v)
  }
  return out
}

export type Cron = { sets: Set<number>[]; domStar: boolean; dowStar: boolean }

export function parseCron(expr: string): Cron {
  const f = expr.trim().split(/\s+/)
  if (f.length !== 5) throw new Error(`cron "${expr}" needs 5 fields: minute hour day month weekday`)
  const sets = f.map((s, i) => fieldSet(s, FIELDS[i]!))
  if (sets[4]!.has(7)) sets[4]!.add(0)
  return { sets, domStar: f[2] === '*', dowStar: f[4] === '*' }
}

// Classic cron: day of month and weekday both restricted = either matches.
export function cronMatch(c: Cron, t: number, tz: string): boolean {
  const w = wall(t, tz)
  const [mi, h, dom, mo, dow] = c.sets as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>]
  if (!mi.has(w.mi) || !h.has(w.h) || !mo.has(w.mo)) return false
  const dm = dom.has(w.d), wm = dow.has(w.dow)
  return c.domStar || c.dowStar ? dm && wm : dm || wm
}

// Next minute the cron matches after `t`, within a year; undefined if none.
// An hour that cannot match is skipped whole.
export function nextCron(c: Cron, t: number, tz: string): number | undefined {
  const [, h, dom, mo, dow] = c.sets as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>]
  const end = t + 366 * 86_400_000
  let m = Math.floor(t / MINUTE) * MINUTE + MINUTE
  while (m <= end) {
    const w = wall(m, tz)
    const day = c.domStar || c.dowStar ? dom.has(w.d) && dow.has(w.dow) : dom.has(w.d) || dow.has(w.dow)
    if (!mo.has(w.mo) || !day || !h.has(w.h)) { m += (60 - w.mi) * MINUTE; continue }
    if (cronMatch(c, m, tz)) return m
    m += MINUTE
  }
  return undefined
}

// When a task fires next: its time, or the cron's next match; undefined for
// an invalid cron or one that matches nothing within a year.
export function nextOf(task: Task, now: number, tz: string): number | undefined {
  if (task.cron === undefined) return task.at
  try { return nextCron(parseCron(task.cron), now, task.tz ?? tz) } catch { return undefined }
}

// A time, short, in `tz`: "18:00" today, "Mon 09:00" within a week,
// "12-25 09:00" beyond; "now" if past.
export function short(t: number, now: number, tz: string): string {
  if (t <= now) return 'now'
  const w = wall(t, tz), today = wall(now, tz)
  const p = (n: number) => String(n).padStart(2, '0')
  const hm = `${p(w.h)}:${p(w.mi)}`
  if (w.y === today.y && w.mo === today.mo && w.d === today.d) return hm
  if (t - now < 6 * 86_400_000) return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][w.dow]} ${hm}`
  return `${p(w.mo)}-${p(w.d)} ${hm}`
}

// Every task with when it fires next, soonest first; those that never fire last.
export type Upcoming = { task: Task; next?: number; when: string; tz: string }
export function upcoming(board: Board, now: number, tz: string): Upcoming[] {
  return board.tasks
    .map(task => {
      const z = task.tz ?? tz
      const next = nextOf(task, now, tz)
      return { task, next, tz: z, when: next === undefined ? 'never' : short(next, now, z) }
    })
    .sort((a, b) => (a.next ?? Infinity) - (b.next ?? Infinity))
}

// When the board's next task is due, short, in that task's zone, then its
// label, if any.
export function nextDue(board: Board, now: number, tz: string): string | undefined {
  const best = upcoming(board, now, tz)[0]
  if (best?.next === undefined) return undefined
  const l = best.task.label
  return best.when + (l ? ` ${l.length > 24 ? l.slice(0, 23) + '…' : l}` : '')
}

// ---- the tick ----------------------------------------------------------------

const fmtTime = (t: number, tz: string) => {
  const w = wall(t, tz)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${w.y}-${p(w.mo)}-${p(w.d)} ${p(w.h)}:${p(w.mi)} ${tz}`
}

export function fireText(task: Task, now: number, tz: string): string {
  const label = task.label ? ` (${task.label})` : ''
  const late = task.at !== undefined && now - task.at > LATE_MS
    ? ` LATE, was due ${fmtTime(task.at, task.tz ?? tz)}:` : ':'
  return `${task.id}${label}${late} ${task.prompt.replace(/\n/g, ' ⏎ ')}`
}

// What is due at `now`, given the minutes since the board's last tick. Mutates
// `board`: the tick, and each cron's last firing (recurring tasks are
// fire-and-forget, the next occurrence covers a missed one). One-shots stay
// on the board until delivered (register.ts removes them): `inflight` holds
// the ids already handed out, so they are not handed out twice meanwhile.
export function due(board: Board, now: number, inflight: ReadonlySet<string>, tz: string): Fire[] {
  const nowMin = Math.floor(now / MINUTE) * MINUTE
  const from = Math.max((board.tick ?? nowMin - MINUTE) + MINUTE, nowMin - CATCHUP_MS)
  const fires: Fire[] = []
  for (const task of board.tasks) {
    if (task.cron !== undefined) {
      let c: Cron
      try { c = parseCron(task.cron) } catch { continue }
      let hit: number | undefined
      for (let m = from; m <= nowMin; m += MINUTE)
        if (m > (board.cronFired[task.id] ?? 0) && cronMatch(c, m, task.tz ?? tz)) hit = m
      if (hit === undefined) continue
      board.cronFired[task.id] = hit
      fires.push({ id: task.id, text: fireText(task, now, tz), oneShot: false })
    } else if (task.at !== undefined && task.at <= now && !inflight.has(task.id)) {
      fires.push({ id: task.id, text: fireText(task, now, tz), oneShot: true })
    }
  }
  board.tick = nowMin
  return fires
}

// The board as the tool lists it.
export function listing(board: Board, now: number, tz: string): string {
  if (!board.tasks.length) return 'no scheduled tasks'
  return board.tasks.map(t => {
    const label = t.label ? ` [${t.label}]` : ''
    const prompt = t.prompt.length > 120 ? t.prompt.slice(0, 120) + '…' : t.prompt
    if (t.cron !== undefined) {
      let next = '?'
      try {
        const n = nextCron(parseCron(t.cron), now, t.tz ?? tz)
        next = n === undefined ? 'never' : fmtTime(n, t.tz ?? tz)
      } catch { next = 'invalid cron' }
      return `${t.id} every "${t.cron}" ${t.tz ?? tz}, next ${next}${label}: ${prompt}`
    }
    const when = t.at !== undefined ? fmtTime(t.at, t.tz ?? tz) : '?'
    const state = t.at !== undefined && t.at <= now ? ' (due, not delivered yet)' : ''
    return `${t.id} at ${when}${state}${label}: ${prompt}`
  }).join('\n')
}

export const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(4)), b => b.toString(16).padStart(2, '0')).join('')

// The file of a project's board: one per session directory, so sessions of
// different projects never write the same file.
export const slug = (dir: string) => dir.replace(/[^A-Za-z0-9._-]/g, '-')
