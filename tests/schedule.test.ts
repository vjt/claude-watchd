import { test, expect } from 'claude-code/testing'
import * as S from '../hooks/schedule'

const ROME = 'Europe/Rome'
const at = (iso: string) => Date.parse(iso)

test('wall clock in a zone, both sides of DST', async () => {
  expect(S.wall(at('2026-12-02T08:00:00Z'), ROME)).toEqual({ y: 2026, mo: 12, d: 2, h: 9, mi: 0, dow: 3 })
  expect(S.wall(at('2026-07-01T07:30:00Z'), ROME).h).toBe(9)
  expect(S.fromWall(2026, 12, 3, 9, 0, ROME)).toBe(at('2026-12-03T08:00:00Z'))
  expect(S.fromWall(2026, 7, 3, 9, 0, ROME)).toBe(at('2026-07-03T07:00:00Z'))
})

test('when: relative, zoned, wall clock', async () => {
  const now = at('2026-12-02T13:00:00Z')
  expect(S.parseWhen('+90m', now, ROME)).toBe(now + 90 * 60_000)
  expect(S.parseWhen('+2h', now, ROME)).toBe(now + 2 * 3_600_000)
  expect(S.parseWhen('+1d', now, ROME)).toBe(now + 86_400_000)
  expect(S.parseWhen('2026-12-03T09:00+01:00', now, 'UTC')).toBe(at('2026-12-03T08:00:00Z'))
  expect(S.parseWhen('2026-12-03T09:00Z', now, ROME)).toBe(at('2026-12-03T09:00:00Z'))
  expect(S.parseWhen('2026-12-03 09:00', now, ROME)).toBe(at('2026-12-03T08:00:00Z'))
  expect(S.parseWhen('2026-12-03 09:00', now, 'UTC')).toBe(at('2026-12-03T09:00:00Z'))
  expect(() => S.parseWhen('tomorrow', now, ROME)).toThrow()
})

test('cron: fields, steps, lists, weekday 7, dom/dow OR', async () => {
  const c = S.parseCron('*/15 9-18 * * 1-5')
  expect(S.cronMatch(c, at('2026-12-02T08:30:00Z'), ROME)).toBe(true)   // Wed 09:30 Rome
  expect(S.cronMatch(c, at('2026-12-02T08:31:00Z'), ROME)).toBe(false)
  expect(S.cronMatch(c, at('2026-12-06T08:30:00Z'), ROME)).toBe(false)  // Sunday
  expect(S.cronMatch(S.parseCron('0 9 * * 7'), at('2026-12-06T08:00:00Z'), ROME)).toBe(true)
  const or = S.parseCron('0 9 1 * 1')                                   // the 1st, or any Monday
  expect(S.cronMatch(or, at('2026-12-01T08:00:00Z'), ROME)).toBe(true)  // Tue 1st
  expect(S.cronMatch(or, at('2026-12-07T08:00:00Z'), ROME)).toBe(true)  // Mon 7th
  expect(S.cronMatch(or, at('2026-12-08T08:00:00Z'), ROME)).toBe(false)
  expect(S.cronMatch(S.parseCron('17 * * * *'), at('2026-12-02T13:17:00Z'), 'UTC')).toBe(true)
  expect(() => S.parseCron('* * *')).toThrow()
  expect(() => S.parseCron('60 * * * *')).toThrow()
  expect(() => S.parseCron('a * * * *')).toThrow()
  expect(S.nextCron(S.parseCron('0 9 * * 1'), at('2026-12-02T13:00:00Z'), ROME)).toBe(at('2026-12-07T08:00:00Z'))
})

test('due: a cron fires once per match, a downtime is not replayed past 10 minutes', async () => {
  const b: S.Board = { tasks: [{ id: 'c', prompt: 'p', created: 0, cron: '* * * * *', tz: 'UTC' }], cronFired: {} }
  const t0 = at('2026-12-02T13:00:20Z')
  expect(S.due(b, t0, new Set(), 'UTC').length).toBe(1)
  expect(S.due(b, t0 + 15_000, new Set(), 'UTC').length).toBe(0)       // same minute
  expect(S.due(b, t0 + 60_000, new Set(), 'UTC').length).toBe(1)
  const hourly: S.Board = { tasks: [{ id: 'h', prompt: 'p', created: 0, cron: '0 * * * *', tz: 'UTC' }], cronFired: {}, tick: at('2026-12-02T12:00:00Z') }
  expect(S.due(hourly, at('2026-12-02T13:05:00Z'), new Set(), 'UTC').length).toBe(1)  // 13:00, 5 min late
  const stale: S.Board = { tasks: [{ id: 'h', prompt: 'p', created: 0, cron: '0 * * * *', tz: 'UTC' }], cronFired: {}, tick: at('2026-12-02T12:00:00Z') }
  expect(S.due(stale, at('2026-12-02T13:30:00Z'), new Set(), 'UTC').length).toBe(0)   // 30 min late: skipped
})

test('due: a one-shot fires until delivered, LATE when missed', async () => {
  const b: S.Board = { tasks: [{ id: 'o', prompt: 'call\nmum', created: 0, at: at('2026-12-02T09:00:00Z'), label: 'mum' }], cronFired: {} }
  expect(S.due(b, at('2026-12-02T08:59:00Z'), new Set(), 'UTC')).toEqual([])
  const [f] = S.due(b, at('2026-12-02T09:00:10Z'), new Set(), 'UTC')
  expect(f).toEqual({ id: 'o', text: 'o (mum): call ⏎ mum', oneShot: true })
  expect(S.due(b, at('2026-12-02T09:00:40Z'), new Set(['o']), 'UTC')).toEqual([])  // in flight
  const [late] = S.due(b, at('2026-12-02T11:00:00Z'), new Set(), ROME)
  expect(late!.text).toBe('o (mum) LATE, was due 2026-12-02 10:00 Europe/Rome: call ⏎ mum')
})

test('listing and slug', async () => {
  const b: S.Board = { tasks: [{ id: 'c', prompt: 'weekly', created: 0, cron: '0 9 * * 1', tz: ROME }], cronFired: {} }
  expect(S.listing(b, at('2026-12-02T13:00:00Z'), 'UTC')).toBe('c every "0 9 * * 1" Europe/Rome, next 2026-12-07 09:00 Europe/Rome: weekly')
  expect(S.listing(S.emptyBoard(), 0, 'UTC')).toBe('no scheduled tasks')
  expect(S.slug('/home/vjt/code/noema')).toBe('-home-vjt-code-noema')
  expect(S.newId()).toMatch(/^[0-9a-f]{8}$/)
})

test('nextDue: the soonest task, short', async () => {
  const now = at('2026-12-02T13:00:00Z')  // Wed 14:00 Rome
  const b = (tasks: S.Task[]): S.Board => ({ tasks, cronFired: {} })
  expect(S.nextDue(b([]), now, ROME)).toBe(undefined)
  expect(S.nextDue(b([{ id: 'a', prompt: 'p', created: 0, at: at('2026-12-02T17:00:00Z') }]), now, ROME)).toBe('18:00')
  expect(S.nextDue(b([{ id: 'c', prompt: 'p', created: 0, cron: '0 9 * * 1', tz: ROME }]), now, 'UTC')).toBe('Mon 09:00')
  expect(S.nextDue(b([{ id: 'c', prompt: 'p', created: 0, cron: '0 9 25 12 *', tz: ROME }]), now, 'UTC')).toBe('12-25 09:00')
  expect(S.nextDue(b([{ id: 'o', prompt: 'p', created: 0, at: now - 1 }]), now, ROME)).toBe('now')
  expect(S.nextDue(b([{ id: 'l', prompt: 'p', created: 0, at: at('2026-12-02T17:00:00Z'), label: 'giro posta' }]), now, ROME)).toBe('18:00 giro posta')
  expect(S.nextCron(S.parseCron('30 2 29 2 *'), now, 'UTC')).toBe(undefined)  // no Feb 29 within a year
})

test('upcoming: every task, soonest first, never last', async () => {
  const now = at('2026-12-02T13:00:00Z')  // Wed 14:00 Rome
  const b: S.Board = { cronFired: {}, tasks: [
    { id: 'n', prompt: 'p', created: 0, cron: '30 2 29 2 *' },
    { id: 'w', prompt: 'p', created: 0, cron: '0 9 * * 1', tz: ROME, label: 'weekly' },
    { id: 'a', prompt: 'p', created: 0, at: at('2026-12-02T17:00:00Z') },
    { id: 'x', prompt: 'p', created: 0, cron: 'bad' },
    { id: 'o', prompt: 'p', created: 0, at: now - 1 },
  ] }
  const u = S.upcoming(b, now, ROME)
  expect(u.map(x => [x.task.id, x.when])).toEqual([['o', 'now'], ['a', '18:00'], ['w', 'Mon 09:00'], ['n', 'never'], ['x', 'never']])
  expect(u[2]!.next).toBe(at('2026-12-07T08:00:00Z'))
  expect(S.nextDue(b, now, ROME)).toBe('now')
  expect(S.nextDue({ cronFired: {}, tasks: [b.tasks[0]!] }, now, ROME)).toBe(undefined)
})
