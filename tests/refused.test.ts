import { test, expect, mock } from 'claude-code/testing'

// A prompt the engine refuses ({ drop }: after a Stop, plugin input is refused
// until the person sends input) or fails to take: its lines were gone, and the
// watch's `seen` told its source they had reached the model (2026-12-13: four
// voice messages lost after an Esc). Now they stay held, `seen` waits for the
// delivery, the reason is in the status line, and nothing retries in a loop:
// the next line goes in with them.
test('a refused prompt: its lines stay held, unseen, and go in with the next line', async ($, on) => {
  const clock = mock.clock(on, { now: Date.parse('2026-12-13T15:13:00Z') })
  const files = new Map<string, string>([
    ['/p/.claude/watchd.json', JSON.stringify({ watches: [{ name: 'voce', argv: ['voce'], seen: ['ack'] }] })],
  ])
  on('session.root', async () => ({ value: '/p' }))
  on('process.hookEnv', async () => ({ value: { CLAUDE_PLUGIN_DATA: '/data', CLAUDE_PID: '4242' } }))
  on('fs.exists', async ($, e) => ({ value: files.has(e.path) }))
  on('fs.read', async ($, e) => {
    const t = files.get(e.path)
    if (t === undefined) throw new Error(`read ${e.path} failed: ENOENT`)
    return { value: t }
  })
  on('fs.write', async ($, e) => { files.set(e.path, e.text); return { value: undefined } })
  on('process.run', async ($, e) => {
    const [, , , from, to] = e.argv
    files.set(to!, files.get(from!)!)
    files.delete(from!)
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  let refuse = true
  const tries: string[] = []
  const prompts: string[] = []
  on('prompt.submit', async ($, e) => {
    tries.push(e.text)
    if (refuse) return { drop: 'a Stop stands' }
    prompts.push(e.text)
    return { text: e.text }
  })
  on('session.start', async ($, e) => ({ cwd: e.cwd }))
  on('command.register', async () => ({ value: undefined }) as never)
  on('tool.register', async () => ({ value: undefined }) as never)
  const status: (string | undefined)[] = []
  on('ui.status', async ($, e) => { status.push(e.text); return { value: undefined } })
  on('ui.log', async () => ({ value: undefined }))
  // `voce` prints when told; `ack` (its seen command) records its stdin.
  const acked: string[] = []
  let say: (text: string) => void = () => {}
  on('process.spawn', async function* ($, e) {
    if (e.argv[0] === 'ack') {
      acked.push(e.input ?? '')
      return { value: { code: 0, signal: null } }
    }
    const out: string[] = []
    let wake: () => void = () => {}
    say = text => { out.push(text); wake() }
    for (;;) {
      while (out.length) yield { stream: 'stdout' as const, text: out.shift()! }
      await new Promise<void>(r => { wake = r })
    }
  })

  await $.session.start({ cwd: '/p', surface: null, isInteractive: false })
  await clock.settle()

  say('MSG one\n')
  await clock.advance(200)
  expect(tries).toEqual(['[voce] MSG one'])
  expect(prompts).toEqual([])
  expect(acked).toEqual([])                                 // not seen: it never reached the model
  expect(status.at(-1)).toBe('1 watch · ⚠ submit')
  const state = () => JSON.parse(files.get('/data/state/-p.json')!)
  expect(state().held).toEqual({ voce: 1 })               // what waits, for voce's page
  expect(state().problems).toEqual({ submit: 'refused: a Stop stands' })

  await clock.advance(60_000)                               // no retry loop
  expect(tries.length).toBe(1)

  refuse = false
  say('MSG two\n')
  await clock.advance(200)
  expect(prompts).toEqual(['[voce] MSG one\n[voce] MSG two'])
  expect(acked).toEqual(['MSG one\nMSG two\n'])
  expect(status.at(-1)).toBe('1 watch')
  expect(state()).not.toHaveProperty('held')
  expect(state()).not.toHaveProperty('problems')
})
