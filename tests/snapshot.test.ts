import { test, expect } from 'claude-code/testing'
import type * as S from '../hooks/schedule'
import { snapshot, type WatchInfo } from '../hooks/snapshot'

const ROME = 'Europe/Rome'
const at = (iso: string) => Date.parse(iso)

test('snapshot: watches in order, without command or words; tasks soonest first with their next time', async () => {
  const now = at('2026-12-02T13:00:00Z')  // Wed 14:00 Rome
  const watches = new Map<string, WatchInfo & { cmd: string; lastLine?: string }>([
    ['bot', { cmd: 'tail -F bot.log', state: 'up', since: now - 7_200_000, restarts: 0, lines: 41, last: now - 180_000, lastLine: 'MSG hello' }],
    ['alarms', { cmd: 'bash alarms.sh', state: 'restarting', since: now - 12_000, restarts: 1, lines: 0 }],
    ['mail', { cmd: 'mail.sh', state: 'dead', since: now - 60_000, restarts: 5, lines: 3, last: now - 900_000 }],
  ])
  const board: S.Board = { cronFired: {}, tasks: [
    { id: 'w', prompt: 'check the backups', created: 0, cron: '0 9 * * 1', tz: ROME, label: 'backups' },
    { id: 'a', prompt: 'renew the certificate', created: 0, at: at('2026-12-02T17:00:00Z') },
    { id: 'n', prompt: 'never', created: 0, cron: '30 2 29 2 *' },
  ] }
  const s = snapshot('/home/me/project', 4242, watches, board, now, 'UTC')
  expect(s).toEqual({
    dir: '/home/me/project', pid: 4242, tz: 'UTC',
    watches: [
      { name: 'bot', state: 'up', since: now - 7_200_000, restarts: 0, lines: 41, last: now - 180_000 },
      { name: 'alarms', state: 'restarting', since: now - 12_000, restarts: 1, lines: 0 },
      { name: 'mail', state: 'dead', since: now - 60_000, restarts: 5, lines: 3, last: now - 900_000 },
    ],
    tasks: [
      { id: 'a', kind: 'at', tz: 'UTC', next: at('2026-12-02T17:00:00Z'), prompt: 'renew the certificate' },
      { id: 'w', label: 'backups', kind: 'cron', cron: '0 9 * * 1', tz: ROME, next: at('2026-12-07T08:00:00Z'), prompt: 'check the backups' },
      { id: 'n', kind: 'cron', cron: '30 2 29 2 *', tz: 'UTC', prompt: 'never' },
    ],
  })
  expect(JSON.stringify(s)).not.toContain('tail -F')
  expect(JSON.stringify(s)).not.toContain('MSG hello')
})

test('snapshot: no schedule yet, no pid', async () => {
  expect(snapshot('/p', undefined, new Map(), undefined, 0, 'UTC')).toEqual({ dir: '/p', tz: 'UTC', watches: [], tasks: [] })
})
