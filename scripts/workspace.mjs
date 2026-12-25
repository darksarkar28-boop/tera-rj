#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { getValidatedEnv } from '../server/utils/env.ts'
import { provisionSignedSession, provisionTenantAndApiKey } from '../server/utils/authGuard.ts'
import { openDatabase, transaction } from '../server/utils/db.ts'
import { hmacSha256Hex } from '../core/shared/r31_prod_kernel.ts'

const [command, tenantId, subject, role, ...extra] = process.argv.slice(2)
const usages = 'workspace.mjs migrate | issue-key TENANT ACTOR ROLE | issue-session TENANT ACTOR ROLE | revoke TENANT CREDENTIAL_ID'
const valid = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}$/.test(value)
const issuing = command === 'issue-key' || command === 'issue-session'
if (extra.length || (command === 'migrate' ? tenantId !== undefined :
  !valid(tenantId) || !valid(subject) || (issuing ? !['reader', 'writer', 'admin'].includes(role) : command !== 'revoke' || role !== undefined))) {
  throw new Error(usages)
}

process.umask(0o077)
const env = getValidatedEnv()
if (env.TERA_RJ_DB_PATH === ':memory:') throw new Error('Set a persistent TERA_RJ_DB_PATH for administration.')
const db = openDatabase()
try {
  const result = transaction(db, () => {
    if (command === 'migrate') return { migrations: db.prepare('SELECT count(*) n FROM _r31_migrations').get().n }
    const actor = { tenantId, actorId: subject, roles: [role] }
    const status = db.prepare('SELECT status FROM r31_tenants WHERE id = ?').get(tenantId)
    if (issuing && status && status.status !== 'active') throw new Error('Inactive tenant')
    let credential
    let id = subject
    if (command === 'issue-key') {
      const issued = provisionTenantAndApiKey(db, actor)
      credential = issued.apiKey
      id = issued.keyId
    } else if (command === 'issue-session') {
      const issued = provisionSignedSession(db, env, actor)
      credential = issued.token
      id = issued.sessionId
    } else {
      const keys = db.prepare('UPDATE r31_api_keys SET revoked = 1 WHERE tenant_id = ? AND id = ? AND revoked = 0').run(tenantId, id)
      const sessions = db.prepare('UPDATE r31_sessions SET revoked = 1 WHERE tenant_id = ? AND id = ? AND revoked = 0').run(tenantId, id)
      if (keys.changes + sessions.changes !== 1) throw new Error('Expected a single active credential for this tenant')
    }
    const now = new Date().toISOString()
    const event = JSON.stringify({ command, tenantId, subject, role, id, now })
    db.prepare(`INSERT INTO r31_audit_events
      (id, tenant_id, actor_id, event_type, resource_id, checksum, payload_json, created_at)
      VALUES (?, ?, 'local-operator', ?, ?, ?, ?, ?)`)
      .run(randomUUID(), tenantId, 'credential.' + command, id, hmacSha256Hex(event, env.TERA_RJ_AUTH_SIGNING_SECRET), event, now)
    return { tenantId, id, credential }
  })
  console.log(JSON.stringify(result))
} finally {
  db.close()
}
