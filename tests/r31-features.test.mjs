import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workspaceFeatures } from '../scripts/workspaceFeatures.ts'

function checkout(t) {
  const root = mkdtempSync(join(tmpdir(), 'r31-discovery-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  cpSync('pages/unified', join(root, 'pages/unified'), { recursive: true })
  mkdirSync(join(root, 'server/api/v2/tera_rj'), { recursive: true })
  return root
}

test('build advertises only complete endpoints, including the first and last of 80 slots', t => {
  const root = checkout(t)
  assert.deepEqual(workspaceFeatures(root), { r31WorkspaceFeatures: {}, r31Endpoints: {}, r31Batches: {} })
  const endpoints = Array.from({ length: 16 }, (_, i) =>
    readFileSync(join(root, 'pages/unified', `batch-${i + 1}.vue`), 'utf8').match(/\/api\/v2\/tera_rj\/[a-z0-9_-]+/g)).flat()
  assert.equal(new Set(endpoints).size, 80)
  for (const path of endpoints) {
    for (const method of ['get', 'post', 'patch', 'delete']) {
      if (method === 'delete' && path === endpoints[1]) continue
      writeFileSync(join(root, 'server', path + '.' + method + '.ts'), '')
    }
  }
  const partial = workspaceFeatures(root)
  assert.equal(Object.keys(partial.r31WorkspaceFeatures).length, 79)
  assert.equal(partial.r31WorkspaceFeatures['R31-F01'], true)
  assert.equal(partial.r31WorkspaceFeatures['R31-F80'], true)
  assert.equal(partial.r31WorkspaceFeatures['R31-F02'], undefined)
  assert.equal(partial.r31Endpoints[endpoints[1]], undefined)
  assert.equal(partial.r31Batches[1], undefined)
  assert.equal(partial.r31Batches[16], true)
  writeFileSync(join(root, 'server', endpoints[1] + '.delete.ts'), '')
  const full = workspaceFeatures(root)
  assert.equal(Object.keys(full.r31Batches).length, 16)
  assert.equal(Object.keys(full.r31WorkspaceFeatures).length, 80)
})

test('build rejects missing, repeated or mismatched workspace registrations', t => {
  const root = checkout(t)
  const path = join(root, 'pages/unified/batch-1.vue')
  const original = readFileSync(path, 'utf8')
  for (const value of ['invalid', 'R31-F02', 'R31-F80']) {
    writeFileSync(path, original.replace("code: 'R31-F01'", "code: '" + value + "'"))
    assert.throws(() => workspaceFeatures(root), /workspace registration/)
  }
})
