import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { workspace } from './fixtures/workspace.mjs'
import { canonicalJson } from '../core/shared/r31_prod_kernel.ts'

test('packaged server applies migrations outside the checkout and fails closed without configuration', async t => {
  const { serve } = workspace(t)
  const { base } = await serve({ TERA_RJ_AUTH_SIGNING_SECRET: '' })
  const res = await fetch(base + '/api/v2/session/bootstrap')
  assert.equal(res.status, 503)
  assert.match(res.headers.get('cache-control'), /no-store/)
  assert.equal((await res.json()).error.code, 'WORKSPACE_UNAVAILABLE')
})

test('production session API isolates users across two servers and records one settings revision', async t => {
  const { admin, serve, env } = workspace(t)
  const [{ base, logs }, second] = await Promise.all([serve(), serve()])
  const bootstrap = '/api/v2/session/bootstrap'
  const read = (headers = {}, host = base) => fetch(host + bootstrap, { headers })
  assert.equal((await read()).status, 401)
  assert.equal(admin('migrate').migrations, 18)
  const key = admin('issue-key', 'org', 'author', 'writer')
  const sibling = admin('issue-session', 'org', 'other', 'reader')
  const session = admin('issue-session', 'org', 'author', 'writer')
  const other = admin('issue-key', 'other', 'author', 'writer')
  const headers = { 'x-api-key': key.credential }
  const reader = { authorization: 'Bearer ' + sibling.credential }
  const cookie = { cookie: 'tera_rj_session=' + session.credential }
  const write = (body, auth = headers, host = base) => fetch(host + '/api/v2/session/preferences', {
    method: 'PATCH', headers: { 'content-type': 'application/json', ...auth },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  assert.equal((await read({ ...headers, 'x-tenant-id': 'other' })).status, 403)
  assert.equal((await read({ cookie: 'tera_rj_session=%xz' })).status, 401)
  const protectedRoute = base + '/api/v2/tera_rj/standalone-web-application'
  assert.equal((await fetch(protectedRoute, { headers: { 'x-tenant-id': 'org' } })).status, 401)
  assert.equal((await fetch(protectedRoute + '?tenant_id=other', { headers })).status, 403)
  assert.equal((await fetch(protectedRoute, { method: 'POST', headers: reader })).status, 403)
  assert.equal((await fetch(protectedRoute, { method: 'POST', headers: cookie })).status, 403)
  const first = await read(headers)
  assert.match(first.headers.get('cache-control'), /no-store/)
  const doc = await first.json()
  assert.equal(doc.ok, true)
  assert.equal(doc.schema_version, 'internal.core.v1')
  assert.equal(doc.user_id, 'author')
  assert.equal(doc.tenant_id, 'org')
  assert.ok(Array.isArray(doc.enabled_features))
  assert.equal(doc.bootstrap.version, 0)
  assert.equal(doc.bootstrap.bootstrap_signature_hex,
    createHmac('sha256', env.TERA_RJ_AUTH_SIGNING_SECRET).update(canonicalJson(doc.bootstrap.bootstrap_claims)).digest('hex'))
  assert.ok(!JSON.stringify(doc).includes(key.credential))
  const input = { expected_version: 0, high_contrast: true, home_route: '/tools/pdf-tools' }
  assert.equal((await write(input, reader)).status, 403)
  assert.equal((await write(input, cookie)).status, 403)
  assert.equal((await write('{')).status, 400)
  assert.equal((await write({ ...input, actor_id: 'victim' })).status, 422)
  assert.equal((await write({ ...input, home_route: '//example.org' })).status, 422)
  assert.equal((await write({ ...input, expected_version: -1 })).status, 422)
  assert.equal((await write('x'.repeat(2049))).status, 413)
  assert.equal((await write(input, { ...headers, 'content-type': 'text/plain' })).status, 415)
  const results = await Promise.all([write(input), write(input, headers, second.base)])
  assert.deepEqual(results.map(x => x.status).sort(), [200, 409])
  assert.equal((await (await read(cookie, second.base)).json()).bootstrap.version, 1)
  assert.equal((await (await read(reader)).json()).bootstrap.version, 0)
  assert.equal((await (await read({ 'x-api-key': other.credential })).json()).bootstrap.version, 0)
  const db = new DatabaseSync(env.TERA_RJ_DB_PATH)
  try {
    // Hold this tenant at the burst limit across both workers without racing the clock.
    const result = db.prepare('UPDATE r31_bootstrap_limits SET credits = 0, last_refill_ms = ? WHERE tenant_id = ?')
      .run(Date.now() + 60000, 'org')
    assert.equal(result.changes, 1)
    const limited = await read(reader, second.base)
    assert.equal(limited.status, 429)
    assert.equal(limited.headers.get('retry-after'), '1')
    assert.equal((await write({ ...input, expected_version: 1 })).status, 429)
    assert.equal((await read({ 'x-api-key': other.credential })).status, 200)
  } finally {
    db.close()
  }
  admin('revoke', 'org', key.id)
  admin('revoke', 'org', session.id)
  assert.equal((await read(headers, second.base)).status, 401)
  assert.equal((await read(cookie)).status, 401)
  for (const secret of [key.credential, session.credential, sibling.credential]) assert.ok(!(logs() + second.logs()).includes(secret))
})
