import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { authenticateRequest, provisionSignedSession, provisionTenantAndApiKey } from '../server/utils/authGuard.ts'
import { openDatabase } from '../server/utils/db.ts'
import { getValidatedEnv } from '../server/utils/env.ts'

const TEST_ENV = getValidatedEnv({
  TERA_RJ_AUTH_SIGNING_SECRET: 'test-signing-secret-with-at-least-32-characters-001',
  TERA_RJ_ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-characters-002',
  TERA_RJ_DB_PATH: ':memory:',
  NODE_ENV: 'test',
})

describe('Phase 0 Centralized Fail-Closed Auth Guard & SQLite Store', () => {
  let db
  let alphaKey
  let alphaReaderKey
  let alphaSession
  let betaKey

  before(() => {
    db = openDatabase(':memory:')
    alphaKey = provisionTenantAndApiKey(db, {
      tenantId: 'tenant-alpha',
      actorId: 'actor-alpha-admin',
      roles: ['admin', 'writer'],
    }).apiKey
    alphaReaderKey = provisionTenantAndApiKey(db, {
      tenantId: 'tenant-alpha',
      actorId: 'actor-alpha-reader',
      roles: ['reader'],
    }).apiKey
    alphaSession = provisionSignedSession(db, TEST_ENV, {
      tenantId: 'tenant-alpha',
      actorId: 'actor-alpha-session',
      roles: ['writer'],
    }).token
    betaKey = provisionTenantAndApiKey(db, {
      tenantId: 'tenant-beta',
      actorId: 'actor-beta-admin',
      roles: ['admin'],
    }).apiKey
  })

  after(() => {
    db.close()
  })

  it('rejects missing credentials and spoofed-only raw identity headers with 401', () => {
    const r1 = authenticateRequest(db, {}, { env: TEST_ENV })
    assert.equal(r1.ok, false)
    assert.equal(r1.statusCode, 401)
    assert.equal(r1.code, 'UNAUTHENTICATED')
    assert.equal(r1.headers['Cache-Control'], 'no-store')

    const r2 = authenticateRequest(db, {
      'x-tenant-id': 'tenant-alpha',
      'x-actor-id': 'spoofed-admin',
      'x-actor-roles': 'admin',
      'x-actor-permissions': '*',
    }, { env: TEST_ENV })
    assert.equal(r2.ok, false)
    assert.equal(r2.statusCode, 401)
  })

  it('authenticates valid DB SHA-256 API key and signed HMAC-SHA256 session token', () => {
    const rKey = authenticateRequest(db, { 'x-api-key': alphaKey }, { requiredRoles: ['writer'], env: TEST_ENV })
    assert.equal(rKey.ok, true)
    assert.equal(rKey.principal.tenantId, 'tenant-alpha')
    assert.equal(rKey.principal.authMethod, 'api_key')

    const rSess = authenticateRequest(db, { authorization: `Bearer ${alphaSession}` }, { requiredRoles: ['writer'], env: TEST_ENV })
    assert.equal(rSess.ok, true)
    assert.equal(rSess.principal.tenantId, 'tenant-alpha')
    assert.equal(rSess.principal.authMethod, 'session_token')

    const rCookie = authenticateRequest(db, { cookie: `tera_rj_session=${encodeURIComponent(alphaSession)}` }, { requiredRoles: ['writer'], env: TEST_ENV })
    assert.equal(rCookie.ok, true)
  })

  it('identifies the selected credential and rejects ambiguous or empty overrides', () => {
    const cookie = 'tera_rj_session=' + alphaSession
    const verify = headers => authenticateRequest(db, headers, { env: TEST_ENV })
    assert.equal(verify({ cookie }).explicitCredential, false)
    assert.equal(verify({ cookie, 'x-api-key': alphaKey }).explicitCredential, true)
    assert.equal(verify({ cookie, authorization: '   ' }).statusCode, 401)
    assert.equal(verify({ cookie, 'x-api-key': '' }).statusCode, 401)
    assert.equal(verify({ cookie: cookie + '; ' + cookie }).statusCode, 401)
    assert.equal(verify({ 'X-API-Key': alphaKey, 'x-api-key': betaKey }).statusCode, 401)
    assert.equal(verify({ cookie, authorization: 'Bearer ' + alphaSession, 'x-api-key': '' }).statusCode, 401)
  })

  it('rejects tampered session signature with 401', () => {
    const tampered = alphaSession.slice(0, -4) + 'AAAA'
    const res = authenticateRequest(db, { authorization: `Bearer ${tampered}` }, { env: TEST_ENV })
    assert.equal(res.ok, false)
    assert.equal(res.statusCode, 401)
  })

  it('enforces 403 TENANT_HEADER_MISMATCH, 403 TENANT_MISMATCH, and 403 FORBIDDEN_ROLE', () => {
    const headerMismatch = authenticateRequest(
      db,
      { 'x-api-key': alphaKey, 'x-tenant-id': 'tenant-beta' },
      { env: TEST_ENV },
    )
    assert.equal(headerMismatch.ok, false)
    assert.equal(headerMismatch.statusCode, 403)
    assert.equal(headerMismatch.code, 'TENANT_HEADER_MISMATCH')

    const crossTenant = authenticateRequest(
      db,
      { 'x-api-key': betaKey },
      { expectedTenantId: 'tenant-alpha', env: TEST_ENV },
    )
    assert.equal(crossTenant.ok, false)
    assert.equal(crossTenant.statusCode, 403)
    assert.equal(crossTenant.code, 'TENANT_MISMATCH')

    const lowRole = authenticateRequest(
      db,
      { 'x-api-key': alphaReaderKey },
      { requiredRoles: ['admin', 'writer'], env: TEST_ENV },
    )
    assert.equal(lowRole.ok, false)
    assert.equal(lowRole.statusCode, 403)
    assert.equal(lowRole.code, 'FORBIDDEN_ROLE')
  })

  it('rejects missing/short env secrets fail-closed', () => {
    assert.throws(() => getValidatedEnv({ TERA_RJ_AUTH_SIGNING_SECRET: 'short', TERA_RJ_ENCRYPTION_KEY: 'short' }), /Invalid environment/)
  })
})
