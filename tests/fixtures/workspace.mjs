import { spawn, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'r31-service-'))
  const children = new Set()
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode) continue
      const stopped = once(child, 'exit')
      child.kill()
      await stopped
    }
    rmSync(dir, { recursive: true, force: true })
  })
  const env = {
    ...process.env, NODE_ENV: 'production',
    TERA_RJ_AUTH_SIGNING_SECRET: randomBytes(32).toString('hex'),
    TERA_RJ_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    TERA_RJ_DB_PATH: join(dir, 'workspace.sqlite'),
  }
  function admin(...args) {
    return JSON.parse(execFileSync(process.execPath, ['scripts/workspace.mjs', ...args], {
      encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'],
    }))
  }
  async function serve(overrides = {}) {
    const server = createServer()
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address()
    await new Promise(done => server.close(done))
    const base = 'http://127.0.0.1:' + port
    const entry = resolve('.output/server/index.mjs')
    if (!existsSync(resolve('.output/server/db/migrations/0017_workspace_access.sql'))) throw new Error('Rebuild with packaged migrations')
    const child = spawn(process.execPath, [entry], {
      cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...env, ...overrides, NITRO_HOST: '127.0.0.1', NITRO_PORT: String(port) },
    })
    children.add(child)
    let logs = ''
    for (const output of [child.stdout, child.stderr]) {
      output.on('data', bytes => { logs = (logs + bytes.toString()).slice(-3000) })
    }
    const deadline = Date.now() + 30000
    while (Date.now() < deadline && child.exitCode === null) {
      if (logs.includes('Listening on')) return { base, logs: () => logs }
      await delay(100)
    }
    throw new Error('Production service did not listen: ' + logs)
  }
  return { env, serve, admin }
}
