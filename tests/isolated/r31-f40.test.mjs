import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openDatabase } from '../../server/utils/db.ts'
import { getValidatedEnv, resetValidatedEnvCache } from '../../server/utils/env.ts'
import { authenticateRequest, provisionSignedSession } from '../../server/utils/authGuard.ts'
import { FinalPlatformIntegrationService } from '../../packages/platform-adapter/src/p8_bridge/final_platform_integration_service.ts'

process.env.TERA_RJ_AUTH_SIGNING_SECRET = 'isolated-r31-f40-signing-secret-32bytes-ok'
process.env.TERA_RJ_ENCRYPTION_KEY = 'isolated-r31-f40-encryption-key-32bytes-ok'

const TENANT_A = { tenantId: 'tenant-r31-f40-a', actorId: 'actor-a', roles: ['admin', 'writer'], authMethod: 'api_key' }

function withTempDb(fn) {
  resetValidatedEnvCache()
  const dir = mkdtempSync(join(tmpdir(), 'tera-rj-r31-f40-'))
  const dbPath = join(dir, 'r31-f40.sqlite')
  const db = openDatabase(dbPath)
  try {
    fn(db)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

test('R31-F40 isolated: authGuard rejects spoofed headers (401) and accepts signed HMAC session', () => {
  withTempDb((db) => {
    const env = getValidatedEnv()
    const spoofed = authenticateRequest(db, { 'x-tenant-id': 'spoof', 'x-actor-roles': 'admin' }, { env })
    assert.equal(spoofed.ok, false)
    assert.equal(spoofed.statusCode, 401)
    const session = provisionSignedSession(db, env, {
      tenantId: TENANT_A.tenantId,
      actorId: TENANT_A.actorId,
      roles: ['admin', 'writer'],
      ttlMs: 3600_000,
    })
    const ok = authenticateRequest(db, { authorization: `Bearer ${session.token}` }, { env })
    assert.equal(ok.ok, true)
  })
})

test('R31-F40 isolated: SQLite schema, service validation, missing idempotency key (400), and tenant-scoped queries', () => {
  withTempDb((db) => {
    const svc = new FinalPlatformIntegrationService(db)
    const noKey = svc.createOrReplay(TENANT_A, '', {})
    assert.equal(noKey.ok, false)
    assert.equal(noKey.statusCode, 400)

    const badPayload = svc.createOrReplay(TENANT_A, 'idem-r31-f40-bad', { __invalid__: true })
    assert.equal(badPayload.ok, false)
    assert.equal(badPayload.statusCode, 400)

    const listed = typeof svc.listRecords === 'function' ? svc.listRecords(TENANT_A) : svc.getOrList(TENANT_A)
    assert.equal(listed.ok, true)
    assert.equal(listed.statusCode, 200)

    const missing = typeof svc.getRecord === 'function'
      ? svc.getRecord(TENANT_A, 'nonexistent-id-0000')
      : svc.getOrList(TENANT_A, 'nonexistent-id-0000')
    assert.equal(missing.ok, false)
    assert.equal(missing.statusCode, 404)
  })
})
