import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomBytes } from 'node:crypto'
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applySqlMigrations, openDatabase, transaction } from '../server/utils/db.ts'
import { authenticateRequest, provisionSignedSession, provisionTenantAndApiKey } from '../server/utils/authGuard.ts'
import { getValidatedEnv } from '../server/utils/env.ts'
import { takeWorkspaceCredit, workspaceSnapshot } from '../server/utils/workspaceSession.ts'
import { compileBoundedDag, SqliteStateRepository, encryptAes256Gcm, decryptAes256Gcm } from '../core/shared/r31_prod_kernel.ts'

const secrets = {
  TERA_RJ_AUTH_SIGNING_SECRET: randomBytes(32).toString('hex'),
  TERA_RJ_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
}
Object.assign(process.env, secrets, { NODE_ENV: 'test', TERA_RJ_DB_PATH: ':memory:' })
const env = getValidatedEnv()
const actor = { tenantId: 't1', actorId: 'first', roles: ['writer'] }
function file(t) {
  const dir = mkdtempSync(join(tmpdir(), 'r31-db-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
function open(t, path = ':memory:') {
  const db = openDatabase(path)
  t.after(() => db.close())
  return db
}

test('production needs persistent storage and independent signing and encryption keys', () => {
  for (const path of [undefined, ':memory:', 'local.sqlite', 'file::memory:?cache=shared']) {
    assert.throws(() => getValidatedEnv({ ...secrets, NODE_ENV: 'production', TERA_RJ_DB_PATH: path }), /persistent/)
  }
  assert.throws(() => getValidatedEnv({ ...secrets, TERA_RJ_ENCRYPTION_KEY: secrets.TERA_RJ_AUTH_SIGNING_SECRET }), /independent/)
  assert.throws(() => getValidatedEnv({ ...secrets, TERA_RJ_ENCRYPTION_KEY: ' '.repeat(48) }), /Invalid environment/)
})

test('a failed migration rolls back the plan and history, then detects drift on retry', t => {
  const dir = file(t)
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  assert.throws(() => applySqlMigrations(db, dir), /No R31/)
  writeFileSync(join(dir, '0001.sql'), 'CREATE TABLE r31_probe(id INTEGER PRIMARY KEY);')
  writeFileSync(join(dir, '0002.sql'), 'INSERT INTO missing VALUES(1);')
  assert.throws(() => applySqlMigrations(db, dir), /missing/)
  assert.equal(db.prepare('SELECT count(*) n FROM sqlite_master').get().n, 0)
  writeFileSync(join(dir, '0002.sql'), 'INSERT INTO r31_probe VALUES(1);')
  assert.deepEqual(applySqlMigrations(db, dir), ['0001.sql', '0002.sql'])
  assert.deepEqual(applySqlMigrations(db, dir), [])
  writeFileSync(join(dir, '0002.sql'), 'DROP TABLE r31_probe;')
  assert.throws(() => applySqlMigrations(db, dir), /history mismatch/)
  assert.equal(db.prepare('SELECT count(*) n FROM r31_probe').get().n, 1)
})

test('upgrades legacy tracking, pins all migrations and enforces WAL and foreign keys', t => {
  const path = join(file(t), 'db.sqlite')
  const db = open(t, path)
  db.exec('ALTER TABLE _r31_migrations DROP COLUMN digest')
  assert.deepEqual(applySqlMigrations(db), [])
  const db2 = open(t, path)
  assert.equal(db2.prepare('SELECT count(digest) n FROM _r31_migrations').get().n, 18)
  assert.equal(db2.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
  assert.equal(db2.prepare('PRAGMA foreign_keys').get().foreign_keys, 1)
  assert.throws(() => db2.exec("INSERT INTO r31_bootstrap_limits VALUES ('foreign', 1, 10)"), /FOREIGN KEY/)
})

test('disabled tenants, malformed cookies, scope mismatch and conflicting credentials fail closed', t => {
  const db = open(t)
  const k = provisionTenantAndApiKey(db, { ...actor, scopes: ['workspace:read'] })
  const session = provisionSignedSession(db, env, actor)
  const verify = (headers, scope = 'workspace:read') => authenticateRequest(db, headers, { scope, env })
  const key = { 'x-api-key': k.apiKey }
  const bearer = { authorization: 'Bearer ' + session.token }
  assert.equal(verify(key).ok, true)
  assert.equal(verify(key, 'workspace:write').statusCode, 403)
  assert.equal(verify({ cookie: 'tera_rj_session=%xx' }).statusCode, 401)
  assert.equal(verify({ cookie: 'tera_rj_session=' + k.apiKey }).statusCode, 401)
  assert.equal(verify({ ...key, ...bearer }).statusCode, 401)
  assert.equal(verify({ 'x-api-key': [k.apiKey, 'other'] }).statusCode, 401)
  assert.equal(verify(bearer).ok, true)
  db.exec("UPDATE r31_tenants SET status = 'disabled'")
  assert.equal(verify(key).statusCode, 401)
  assert.equal(verify(bearer).statusCode, 401)
  db.exec("UPDATE r31_tenants SET status = 'active'; UPDATE r31_sessions SET actor_id = 'other'; UPDATE r31_api_keys SET revoked = 1")
  assert.equal(verify(bearer).statusCode, 401)
  assert.equal(verify(key).statusCode, 401)
})

test('workspace budget survives a second connection, cannot rewind and refills by tenant', t => {
  const path = join(file(t), 'limits.sqlite')
  const db = open(t, path)
  const other = open(t, path)
  provisionTenantAndApiKey(db, actor)
  provisionTenantAndApiKey(db, { ...actor, tenantId: 't2' })
  for (let i = 0; i < 60; i++) assert.ok(takeWorkspaceCredit(db, 't1', 1000))
  assert.equal(takeWorkspaceCredit(other, 't1', 900), false)
  assert.equal(takeWorkspaceCredit(other, 't1', 1099), false)
  assert.ok(takeWorkspaceCredit(other, 't2', 1000))
  assert.ok(takeWorkspaceCredit(other, 't1', 1100))
  assert.equal(takeWorkspaceCredit(db, 't1', 1100), false)
})

test('settings and audit commit together with conflict detection and per-actor isolation', t => {
  const db = open(t)
  provisionTenantAndApiKey(db, actor)
  const patch = { expected_version: 0, home_route: '/d/terabox', high_contrast: true }
  const save = data => transaction(db, () => workspaceSnapshot(db, actor, data))
  assert.equal(save(patch).version, 1)
  assert.equal(save(patch), null)
  assert.equal(workspaceSnapshot(db, { ...actor, actorId: 'another' }).version, 0)
  assert.equal(db.prepare('SELECT count(*) n FROM r31_audit_events').get().n, 1)
  db.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON r31_audit_events BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END")
  assert.throws(() => save({ ...patch, high_contrast: false, expected_version: 1 }), /audit unavailable/)
  assert.equal(workspaceSnapshot(db, actor).prefs.high_contrast, true)
  assert.equal(workspaceSnapshot(db, actor).version, 1)
})

test('all 80 state tables enforce scoped read, replay lookup, revision and deletion', t => {
  const db = open(t)
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND sql LIKE '%transitions_json%'").all()
  assert.equal(tables.length, 80)
  assert.throws(() => new SqliteStateRepository(db, 'r31_tenants'), /Unsupported/)
  for (const { name } of tables) {
    const repo = new SqliteStateRepository(db, name)
    const rec = { id: 'abc', tenant_id: 'tenant', idempotency_key: 'request', request_hash: 'digest',
      version: 1, payload_json: '{}', audit_checksum: 'hash', status: 'RECEIVED', transitions: [],
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(), deleted_at: null }
    repo.insert(rec)
    assert.equal(repo.findById('other', 'abc'), null, name)
    assert.equal(repo.findByIdempotencyKey('tenant', 'request').id, 'abc')
    assert.equal(repo.findByIdempotencyKey('other', 'request'), null)
    assert.throws(() => repo.insert({ ...rec, id: 'duplicate' }), /UNIQUE/)
    assert.equal(repo.updateOptimistic('tenant', 'abc', 1, rec).record.version, 2)
    assert.equal(repo.updateOptimistic('tenant', 'abc', 1, rec).reason, 'VERSION_CONFLICT')
    assert.equal(repo.softDelete('other', 'abc'), false)
    assert.ok(repo.softDelete('tenant', 'abc'))
    assert.equal(repo.updateOptimistic('tenant', 'abc', 2, rec).reason, 'DELETED')
    assert.deepEqual(repo.listByTenant('tenant'), [])
  }
})

test('kernel rejects cyclic dependencies and authenticates encrypted payloads', () => {
  const nodes = [{ id: 'first', op: 'read', depends_on: [] }, { id: 'second', op: 'write', depends_on: ['first'] }]
  assert.deepEqual(compileBoundedDag(nodes).order, ['first', 'second'])
  assert.equal(compileBoundedDag(nodes, 1).ok, false)
  assert.equal(compileBoundedDag(nodes, 2, 1).ok, false)
  nodes[0].depends_on.push('second')
  assert.equal(compileBoundedDag(nodes).ok, false)
  const encrypted = encryptAes256Gcm('user settings', env)
  assert.equal(decryptAes256Gcm(encrypted, env), 'user settings')
  assert.throws(() => decryptAes256Gcm(encrypted, { ...env, TERA_RJ_ENCRYPTION_KEY: randomBytes(32).toString('hex') }))
})

test('an incomplete release never initializes a partial database', t => {
  const dir = file(t)
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  cpSync('db/migrations', dir, { recursive: true })
  rmSync(join(dir, '0002_batch2_r31_f06_f10.sql'))
  assert.throws(() => applySqlMigrations(db, dir), /Incomplete/)
  assert.equal(db.prepare('SELECT count(*) n FROM sqlite_master').get().n, 0)
})
