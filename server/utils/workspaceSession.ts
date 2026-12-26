import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { getHeader, getHeaders, readRawBody, setHeader, setResponseStatus, type H3Event } from 'h3'
import { z } from 'zod'
import { canonicalJson, createErrorEnvelope, hmacSha256Hex, sha256Hex } from '../../core/shared/r31_prod_kernel.ts'
import { authenticateRequest, type VerifiedPrincipal } from './authGuard.ts'
import { getDatabase, transaction } from './db.ts'
import { getValidatedEnv } from './env.ts'

const routes = ['/', '/d/terabox', '/tools/pairdrop', '/tools/background-remover', '/tools/pdf-tools'] as const
const Preferences = z.strictObject({
  home_route: z.enum(routes),
  high_contrast: z.boolean(),
  expected_version: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - 1),
})

type Settings = z.infer<typeof Preferences>

export function takeWorkspaceCredit(db: DatabaseSync, tenant: string, now: number): boolean {
  return transaction(db, () => {
    const state = db.prepare('SELECT credits, last_refill_ms FROM r31_bootstrap_limits WHERE tenant_id = ?').get(tenant)
    const last = state ? Number(state.last_refill_ms) : now
    const balance = state ? Math.min(60, Number(state.credits) + Math.max(0, now - last) / 100) : 60
    if (balance < 1) return false
    db.prepare(`INSERT INTO r31_bootstrap_limits (tenant_id, credits, last_refill_ms) VALUES (?, ?, ?)
      ON CONFLICT(tenant_id) DO UPDATE SET credits = excluded.credits, last_refill_ms = excluded.last_refill_ms`)
      .run(tenant, balance - 1, Math.max(last, now))
    return true
  })
}

export function workspaceSnapshot(db: DatabaseSync, principal: VerifiedPrincipal, patch?: Settings, canWrite = false) {
  const { tenantId, actorId, roles } = principal
  const secret = getValidatedEnv().TERA_RJ_AUTH_SIGNING_SECRET
  const row = db.prepare(`SELECT home_route, high_contrast, version FROM r31_workspace_settings
    WHERE tenant_id = ? AND actor_id = ?`).get(tenantId, actorId)
  let version = Number(row?.version ?? 0)
  let prefs = { home_route: String(row?.home_route ?? '/'), high_contrast: row?.high_contrast === 1 }
  if (patch) {
    if (patch.expected_version !== version) return null
    const now = new Date().toISOString()
    version++
    prefs = { home_route: patch.home_route, high_contrast: patch.high_contrast }
    db.prepare(`INSERT INTO r31_workspace_settings (tenant_id, actor_id, version, home_route, high_contrast, updated_at)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(tenant_id, actor_id) DO UPDATE SET
      version = excluded.version, home_route = excluded.home_route,
      high_contrast = excluded.high_contrast, updated_at = excluded.updated_at`)
      .run(tenantId, actorId, version, prefs.home_route, Number(prefs.high_contrast), now)
    const payload = canonicalJson({ tenantId, actorId, version, prefs, updated_at: now })
    db.prepare(`INSERT INTO r31_audit_events
      (id, tenant_id, actor_id, event_type, resource_id, checksum, payload_json, created_at)
      VALUES (?, ?, ?, 'workspace.preferences.updated', ?, ?, ?, ?)`)
      .run(randomUUID(), tenantId, actorId, actorId, hmacSha256Hex(payload, secret), payload, now)
  }
  const claims = {
    tenant_id: tenantId, actor_id: actorId, roles, standalone_mode: true,
    version, prefs, routes, can_write_preferences: canWrite, contract: 'contracts.ui.webshell.npm.v1',
  }
  const encoded = canonicalJson(claims)
  return {
    ...claims, active_session_id: principal.authMethod === 'session_token' ? principal.keyOrSessionId : null,
    bootstrap_claims: claims, claims_sha256: sha256Hex(encoded),
    bootstrap_signature_hex: hmacSha256Hex(encoded, secret),
  }
}

export async function handleWorkspace(event: H3Event, write: boolean, installed: readonly string[]) {
  setHeader(event, 'Cache-Control', 'private, no-store')
  setHeader(event, 'Vary', 'Authorization, Cookie, X-API-Key')
  const fail = (statusCode: number, code: string, message: string) => {
    setResponseStatus(event, statusCode)
    return { ok: false as const, statusCode, error: createErrorEnvelope({ code, message, retryable: statusCode === 429 || statusCode === 503 }) }
  }
  try {
    const db = getDatabase()
    const headers = getHeaders(event)
    const authorize = () => authenticateRequest(db, headers, {
      requiredRoles: write ? ['admin', 'writer'] : ['admin', 'writer', 'reader'],
      scope: write ? 'workspace:write' : 'workspace:read',
    })
    const auth = authorize()
    if (!auth.ok) return fail(auth.statusCode, auth.code, auth.message)
    if (write && !auth.explicitCredential) {
      return fail(403, 'EXPLICIT_CREDENTIAL_REQUIRED', 'Use an API key or bearer session to change settings')
    }
    if (!takeWorkspaceCredit(db, auth.principal.tenantId, Date.now())) {
      setHeader(event, 'Retry-After', 1)
      return fail(429, 'RATE_LIMITED', 'Workspace request limit reached')
    }
    let patch: Settings | undefined
    if (write) {
      if (getHeader(event, 'content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
        return fail(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send JSON')
      }
      const length = Number(headers['content-length'])
      if (!Number.isSafeInteger(length) || length <= 0 || headers['transfer-encoding']) {
        return fail(411, 'LENGTH_REQUIRED', 'Supply the JSON body length')
      }
      if (length > 2048) return fail(413, 'BODY_TOO_LARGE', 'Settings must fit in 2048 bytes')
      const raw = await readRawBody(event)
      try {
        const parsed = Preferences.safeParse(JSON.parse(raw ?? ''))
        if (parsed.success) patch = parsed.data
      } catch {
        return fail(400, 'BAD_JSON', 'Malformed JSON')
      }
      if (!patch) return fail(422, 'INVALID_PREFERENCES', 'Check version, home route and contrast preference')
    }
    return transaction(db, () => {
      // Recheck revocation inside the write transaction after any asynchronous body read.
      const current = authorize()
      if (!current.ok) return fail(current.statusCode, current.code, current.message)
      const canWrite = current.explicitCredential &&
        current.principal.roles.some(role => role === 'admin' || role === 'writer') &&
        current.scopes.some(scope => scope === '*' || scope === 'workspace:write')
      const snapshot = workspaceSnapshot(db, current.principal, patch, canWrite)
      if (!snapshot) return fail(409, 'VERSION_CONFLICT', 'Settings changed. Reload the session before saving.')
      return {
        ok: true as const, statusCode: 200, bootstrap: snapshot,
        schema_version: 'internal.core.v1', shell_version: snapshot.contract,
        session_id: current.principal.keyOrSessionId,
        user_id: snapshot.actor_id, tenant_id: snapshot.tenant_id,
        enabled_features: installed, issued_at: new Date().toISOString(),
      }
    })
  } catch (error) {
    const incident = fail(503, 'WORKSPACE_UNAVAILABLE', 'Workspace storage or configuration is unavailable')
    console.error('Workspace request failed', incident.error.correlation_id, error instanceof Error ? error.name : 'UnknownError')
    return incident
  }
}
