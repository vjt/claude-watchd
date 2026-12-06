import { test, expect } from 'claude-code/testing'
import { world, DATA, PID } from './world'

// A reload runs session.start again, and its `cwd` is where the session's
// shell stands at that moment, not where the session started. With the shell
// left in another directory by a `cd`, watchd read the config there, found
// none, and started nothing: no watch, no tick, no state file, no word.
test('a reload with the shell in another directory: config, watches and board stay at the project root', async ($, on) => {
  const w = world(on, { root: '/p', files: {
    '/p/.claude/watchd.json': JSON.stringify({ watches: [{ name: 'quiet', command: 'sleep inf' }] }),
  } })
  await $.session.start({ cwd: '/home/me/.claude/projects/-p/memory', surface: null, isInteractive: false })
  await w.clock.settle()

  expect(w.spawns).toEqual([{ name: 'quiet', cwd: '/p',
    env: { WATCHD: 'quiet', WATCHD_DIR: '/p', WATCHD_STATE: `${DATA}/state/-p.json` } }])
  expect(w.state()).toMatchObject({ dir: '/p', pid: Number(PID), watches: [{ name: 'quiet', state: 'up' }] })
  expect(w.state()).not.toHaveProperty('problems')
  const board = () => JSON.parse(w.files.get(`${DATA}/schedule/-p.json`)!)
  const beat = board().lease.beat
  expect(board().lease.owner).toBe(`pid ${PID}`)
  await w.clock.advance(15_000)
  expect(board().lease.beat).toBe(beat + 15_000)
  expect([...w.files.keys()].some(f => f.includes('memory'))).toBe(false)
  expect(w.prompts).toEqual([])
})
