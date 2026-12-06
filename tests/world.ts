import { mock } from 'claude-code/testing'
import type { On } from 'claude-code'

// The host beneath register.ts for a test: a project root, a file system in
// memory, `mv` as a rename in it, and watches that run until stopped. Each
// step that can hang or fail in a session (the data folder, the tool's
// registration) answers as the test says: 'ok', 'reject', or 'never'.

export type Gate = 'ok' | 'reject' | 'never'

export type WorldOptions = {
  root?: string                    // what $.session.root() answers
  files?: Record<string, string>
  hookEnv?: Gate
  toolRegister?: Gate
  now?: number
}

export type Spawn = { name?: string; cwd?: string; env?: Record<string, string> }

export const DATA = '/data'
export const PID = '4242'

export function world(on: On, o: WorldOptions = {}) {
  const clock = mock.clock(on, { now: o.now ?? Date.parse('2026-12-06T11:34:00Z') })
  const files = new Map<string, string>(Object.entries(o.files ?? {}))
  const spawns: Spawn[] = []
  const prompts: string[] = []
  const status: (string | undefined)[] = []
  const never = <T>() => new Promise<T>(() => {})

  on('session.start', async ($, e) => ({ cwd: e.cwd }))
  on('session.root', async () => ({ value: o.root ?? '/p' }))
  on('process.hookEnv', async () => {
    if (o.hookEnv === 'never') return never()
    if (o.hookEnv === 'reject') return { deny: 'cannot make the data folder' }
    return { value: { CLAUDE_PLUGIN_DATA: DATA, CLAUDE_PID: PID } }
  })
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
  on('prompt.submit', async ($, e) => { prompts.push(e.text); return { text: e.text } })
  on('command.register', async () => ({ value: undefined }) as never)
  on('tool.register', async () => {
    if (o.toolRegister === 'never') return never()
    if (o.toolRegister === 'reject') return { deny: 'the tool server did not connect' } as never
    return { value: undefined } as never
  })
  on('ui.status', async ($, e) => { status.push(e.text); return { value: undefined } })
  on('ui.log', async () => ({ value: undefined }))
  on('process.spawn', async function* ($, e) {
    spawns.push({ name: e.env?.WATCHD, cwd: e.cwd, env: e.env })
    await never<void>()
    return { value: { code: 0, signal: null } }
  })

  const state = (dir = o.root ?? '/p') => {
    const t = files.get(`${DATA}/state/${dir.replace(/[^A-Za-z0-9._-]/g, '-')}.json`)
    return t === undefined ? undefined : JSON.parse(t)
  }
  return { clock, files, spawns, prompts, status, state }
}
