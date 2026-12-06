import { test, expect } from 'claude-code/testing'
import { world, DATA } from './world'

// The watches depend on the config alone: the data folder and the schedule's
// tool are set up beside them, and a step that fails is told, not swallowed.

const files = () => ({ '/p/.claude/watchd.json': JSON.stringify({ watches: [{ name: 'quiet', command: 'sleep inf' }] }) })
const start = { cwd: '/p', surface: null, isInteractive: false } as const

test('the data folder never answers: the watches start at the next poll, without WATCHD_STATE', async ($, on) => {
  const w = world(on, { hookEnv: 'never', files: files() })
  void $.session.start(start).catch(() => undefined)  // never settles: its step never answers
  await w.clock.settle()
  expect(w.spawns).toEqual([])                 // the first look waits for the data folder
  await w.clock.advance(5_000)                 // the poll does not
  expect(w.spawns).toEqual([{ name: 'quiet', cwd: '/p', env: { WATCHD: 'quiet', WATCHD_DIR: '/p' } }])
  expect(w.status.at(-1)).toBe('1 watch')
})

test('the tool registration never answers: the watches run and the board ticks', async ($, on) => {
  const w = world(on, { toolRegister: 'never', files: files() })
  void $.session.start(start).catch(() => undefined)  // never settles: its step never answers
  await w.clock.settle()
  expect(w.spawns.map(s => s.name)).toEqual(['quiet'])
  expect(w.spawns[0]!.env?.WATCHD_STATE).toBe(`${DATA}/state/-p.json`)
  const beat = () => JSON.parse(w.files.get(`${DATA}/schedule/-p.json`)!).lease.beat
  const first = beat()
  await w.clock.advance(15_000)
  expect(beat()).toBe(first + 15_000)
  expect(w.state()).toMatchObject({ watches: [{ name: 'quiet', state: 'up' }] })
})

test('the data folder fails: the model is told once, the status says so, the watches run', async ($, on) => {
  const w = world(on, { hookEnv: 'reject', files: files() })
  await $.session.start(start)
  await w.clock.advance(200)
  expect(w.spawns.map(s => s.name)).toEqual(['quiet'])
  expect(w.prompts).toEqual([expect.stringMatching(/^\[watchd\] data folder: .*cannot make the data folder/)])
  expect(w.status.at(-1)).toBe('1 watch · ⚠ data folder')
  await w.clock.advance(60_000)                // polls: the same failure says nothing new
  expect(w.prompts.length).toBe(1)
})

test('the tool registration fails: a problem in the state file and a line; the board ticks', async ($, on) => {
  const w = world(on, { toolRegister: 'reject', files: files() })
  await $.session.start(start)
  await w.clock.advance(200)
  expect(w.state().problems).toEqual({ 'schedule tool': expect.stringContaining('the tool server did not connect') })
  expect(w.prompts).toEqual([expect.stringMatching(/^\[watchd\] schedule tool: .*did not connect/)])
  expect(w.status.at(-1)).toBe('1 watch · ⚠ schedule tool')
  expect(JSON.parse(w.files.get(`${DATA}/schedule/-p.json`)!).lease.owner).toBe('pid 4242')
})

test('an unreadable board: a problem while it lasts, told as it starts and as it ends', async ($, on) => {
  const BOARD = `${DATA}/schedule/-p.json`
  const w = world(on, { files: { ...files(), [BOARD]: 'not json' } })
  await $.session.start(start)
  await w.clock.advance(200)
  expect(w.state().problems).toEqual({ board: expect.stringContaining(`unreadable ${BOARD}`) })
  expect(w.status.at(-1)).toBe('1 watch · ⚠ board')
  await w.clock.advance(15_000)                // still unreadable: nothing new
  expect(w.prompts.length).toBe(1)

  w.files.set(BOARD, JSON.stringify({ tasks: [], cronFired: {} }))
  await w.clock.advance(15_000)
  expect(w.state()).not.toHaveProperty('problems')
  expect(w.status.at(-1)).toBe('1 watch')
  await w.clock.advance(200)
  expect(w.prompts).toEqual([expect.stringMatching(/^\[watchd\] board: unreadable/), '[watchd] board: works again'])
})

test('a config written after the start: its first watches carry WATCHD_STATE', async ($, on) => {
  const w = world(on)
  await $.session.start(start)
  await w.clock.settle()
  expect(w.spawns).toEqual([])
  w.files.set('/p/.claude/watchd.json', files()['/p/.claude/watchd.json'])
  await w.clock.advance(5_000)
  expect(w.spawns).toEqual([{ name: 'quiet', cwd: '/p',
    env: { WATCHD: 'quiet', WATCHD_DIR: '/p', WATCHD_STATE: `${DATA}/state/-p.json` } }])
  expect(w.state()).toMatchObject({ watches: [{ name: 'quiet', state: 'up' }] })
})
