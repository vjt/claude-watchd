import { test, expect, mock } from 'claude-code/testing'

// register.ts end to end, the host mocked: a config with two watches, the
// plugin's data folder, a file system in memory, `mv` as a rename in it.
test('the state file: renamed into place on start, on lines, on an exit; its path in every watch', async ($, on) => {
  const T0 = Date.parse('2026-12-02T13:00:00Z')
  const clock = mock.clock(on, { now: T0 })
  const files = new Map<string, string>([
    ['/p/.claude/watchd.json', JSON.stringify({ watches: [{ name: 'bot', argv: ['bot'] }, { name: 'quiet', command: 'sleep inf' }] })],
    ['/data/schedule/-p.json', JSON.stringify({ cronFired: {}, tasks: [
      { id: 'c1', prompt: 'check the backups', created: 0, cron: '0 9 * * 1', tz: 'Europe/Rome', label: 'backups' }] })],
  ])
  const writes: string[] = []
  const renames: string[][] = []
  on('session.root', async () => ({ value: '/p' }))
  on('process.hookEnv', async () => ({ value: { CLAUDE_PLUGIN_DATA: '/data', CLAUDE_PID: '4242' } }))
  on('fs.exists', async ($, e) => ({ value: files.has(e.path) }))
  on('fs.read', async ($, e) => {
    const t = files.get(e.path)
    if (t === undefined) throw new Error(`read ${e.path} failed: ENOENT`)
    return { value: t }
  })
  on('fs.write', async ($, e) => { writes.push(e.path); files.set(e.path, e.text); return { value: undefined } })
  on('process.run', async ($, e) => {
    const [cmd, , , from, to] = e.argv
    expect([cmd, e.argv[1], e.argv[2]]).toEqual(['mv', '-f', '--'])
    renames.push([from!, to!])
    files.set(to!, files.get(from!)!)
    files.delete(from!)
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  const prompts: string[] = []
  on('prompt.submit', async ($, e) => { prompts.push(e.text); return { text: e.text } })
  on('session.start', async ($, e) => ({ cwd: e.cwd }))
  on('command.register', async () => ({ value: undefined }) as never)
  on('tool.register', async () => ({ value: undefined }) as never)
  on('ui.status', async () => ({ value: undefined }))
  on('ui.log', async () => ({ value: undefined }))
  // The watches: `bot` prints when told and exits when told; `quiet` never ends.
  const envs = new Map<string, Record<string, string> | undefined>()
  let say: (text: string) => void = () => {}
  let quit: () => void = () => {}
  on('process.spawn', async function* ($, e) {
    envs.set(e.env?.WATCHD ?? '?', e.env)
    if (e.env?.WATCHD !== 'bot') {
      await new Promise<void>(() => {})
      return { value: { code: 0, signal: null } }
    }
    const out: string[] = []
    let wake: () => void = () => {}
    let done = false
    say = text => { out.push(text); wake() }
    quit = () => { done = true; wake() }
    for (;;) {
      while (out.length) yield { stream: 'stdout' as const, text: out.shift()! }
      if (done) return { value: { code: 1, signal: null } }
      await new Promise<void>(r => { wake = r })
    }
  })

  await $.session.start({ cwd: '/p', surface: null, isInteractive: false })
  await clock.settle()

  const FILE = '/data/state/-p.json'
  const read = () => JSON.parse(files.get(FILE)!)
  expect(envs.get('bot')).toEqual({ WATCHD: 'bot', WATCHD_DIR: '/p', WATCHD_STATE: FILE })
  expect(envs.get('quiet')?.WATCHD_STATE).toBe(FILE)
  expect(writes.includes(FILE)).toBe(false)                // never written in place
  expect(renames.every(([from, to]) => to === FILE && from === `${FILE}.4242.tmp`)).toBe(true)
  expect(read()).toEqual({
    dir: '/p', pid: 4242, tz: expect.any(String),
    watches: [
      { name: 'bot', state: 'up', since: T0, restarts: 0, lines: 0 },
      { name: 'quiet', state: 'up', since: T0, restarts: 0, lines: 0 },
    ],
    tasks: [{ id: 'c1', label: 'backups', kind: 'cron', cron: '0 9 * * 1', tz: 'Europe/Rome',
      next: Date.parse('2026-12-07T08:00:00Z'), prompt: 'check the backups' }],
  })

  // Two lines: counted, the time of the last; their words stay out.
  await clock.advance(5_000)
  say('MSG one\nMSG two\n')
  await clock.settle()
  expect(read().watches[0]).toEqual({ name: 'bot', state: 'up', since: T0, restarts: 0, lines: 2, last: T0 + 5_000 })
  expect(files.get(FILE)).not.toContain('MSG')
  expect(read().held).toEqual({ bot: 2 })                 // waiting for the batch
  await clock.advance(200)                                  // the batch goes in
  expect(prompts).toEqual(['[bot] MSG one\n[bot] MSG two'])
  expect(read()).not.toHaveProperty('held')

  // Nothing changed: nothing written.
  const before = renames.length
  await clock.advance(14_800)                               // to the schedule tick
  expect(renames.length).toBe(before)

  // An exit: restarting, since the exit.
  quit()
  await clock.settle()
  expect(read().watches[0]).toEqual({ name: 'bot', state: 'restarting', since: T0 + 20_000, restarts: 1, lines: 2, last: T0 + 5_000 })
  await clock.advance(30_000)
  expect(read().watches[0]).toMatchObject({ state: 'up', since: T0 + 50_000, restarts: 1 })
  // restarting (with its exit line waiting), the line delivered, up again
  expect(renames.length).toBe(before + 3)
  expect(files.has(`${FILE}.4242.tmp`)).toBe(false)
})
