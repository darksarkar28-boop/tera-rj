import { getHeaders, setHeader, type H3Event } from 'h3'
import { getDatabase } from './db.ts'
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { getValidatedEnv, type ValidatedEnv } from './env.ts'

export type AuthRole = 'admin' | 'writer' | 'reader'

export interface VerifiedPrincipal {
  tenantId: string
  actorId: string
  roles: AuthRole[]
  authMethod: 'api_key' | 'session_token'
  keyOrSessionId: string
}

export interface AuthGuardSuccess {
  ok: true
  principal: VerifiedPrincipal
  explicitCredential: boolean
  scopes: readonly string[]
  headers: Record<string, string>
}

export interface AuthGuardFailure {
  ok: false
  statusCode: 401 | 403
  code: 'UNAUTHENTICATED' | 'TENANT_HEADER_MISMATCH' | 'TENANT_MISMATCH' | 'FORBIDDEN_ROLE' | 'FORBIDDEN_SCOPE'
  message: string
  headers: Record<string, string>
}

export type AuthGuardResult = AuthGuardSuccess | AuthGuardFailure

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' }
const VALID_ROLES = new Set<string>(['admin', 'writer', 'reader'])

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

export function signSessionToken(
  payload: { sid: string; tid: string; aid: string; exp: number },
  secret: string,
): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = createHmac('sha256', secret).update(encoded, 'utf8').digest('base64url')
  return `r31s.${encoded}.${sig}`
}

export function verifySessionSignature(
  token: string,
  secret: string,
): { sid: string; tid: string; aid: string; exp: number } | null {
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== 'r31s') return null
  const [, encoded, sig] = parts
  const expected = createHmac('sha256', secret).update(encoded, 'utf8').digest('base64url')
  const a = Buffer.from(sig, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
      sid?: unknown; tid?: unknown; aid?: unknown; exp?: unknown
    }
    if (
      typeof parsed.sid !== 'string' ||
      typeof parsed.tid !== 'string' ||
      typeof parsed.aid !== 'string' ||
      typeof parsed.exp !== 'number'
    ) {
      return null
    }
    if (!parsed.sid || !parsed.tid || !parsed.aid || !Number.isSafeInteger(parsed.exp) || Date.now() >= parsed.exp) return null
    return { sid: parsed.sid, tid: parsed.tid, aid: parsed.aid, exp: parsed.exp }
  } catch {
    return null
  }
}

export function provisionTenantAndApiKey(
  db: DatabaseSync,
  input: { tenantId: string; tenantName?: string; actorId: string; roles: AuthRole[]; scopes?: string[] },
): { apiKey: string; keyId: string; lookupHash: string } {
  const now = new Date().toISOString()
  db.prepare('INSERT OR IGNORE INTO r31_tenants (id, name, status, created_at) VALUES (?, ?, ?, ?)')
    .run(input.tenantId, input.tenantName ?? input.tenantId, 'active', now)
  const keyId = randomUUID()
  const rawKey = `r31k_${randomBytes(24).toString('hex')}`
  const lookupHash = sha256Hex(rawKey)
  db.prepare(`
    INSERT INTO r31_api_keys (id, tenant_id, actor_id, lookup_hash, roles_json, scopes_json, revoked, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?)
  `).run(keyId, input.tenantId, input.actorId, lookupHash, JSON.stringify(input.roles), JSON.stringify(input.scopes ?? ['*']), now)
  return { apiKey: rawKey, keyId, lookupHash }
}

export function provisionSignedSession(
  db: DatabaseSync,
  env: ValidatedEnv,
  input: { tenantId: string; actorId: string; roles: AuthRole[]; ttlMs?: number },
): { token: string; sessionId: string } {
  const now = new Date().toISOString()
  const expMs = Date.now() + (input.ttlMs ?? 3600_000)
  const sessionId = randomUUID()
  db.prepare('INSERT OR IGNORE INTO r31_tenants (id, name, status, created_at) VALUES (?, ?, ?, ?)')
    .run(input.tenantId, input.tenantId, 'active', now)
  const token = signSessionToken(
    { sid: sessionId, tid: input.tenantId, aid: input.actorId, exp: expMs },
    env.TERA_RJ_AUTH_SIGNING_SECRET,
  )
  const tokenHash = sha256Hex(token)
  db.prepare(`
    INSERT INTO r31_sessions (id, tenant_id, actor_id, token_hash, roles_json, revoked, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, 0, ?, ?)
  `).run(sessionId, input.tenantId, input.actorId, tokenHash, JSON.stringify(input.roles), new Date(expMs).toISOString(), now)
  return { token, sessionId }
}

function normalizeHeader(headers: Record<string, string | string[] | undefined>, key: string): string | undefined {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === key.toLowerCase()) {
      const val = Array.isArray(v) ? v[0] : v
      return typeof val === 'string' && val.trim() ? val.trim() : undefined
    }
  }
  return undefined
}

function parseSessionCookie(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined
  const matches = cookieHeader.split(';').filter(part => part.trim().split('=', 1)[0] === 'tera_rj_session')
  if (matches.length !== 1) return undefined
  const part = matches[0].trim()
  if (!part.startsWith('tera_rj_session=')) return undefined
  try {
    return decodeURIComponent(part.slice('tera_rj_session='.length))
  } catch {
    return undefined
  }
}

function parseRoles(rawJson: string): AuthRole[] {
  try {
    const arr = JSON.parse(rawJson)
    if (!Array.isArray(arr)) return []
    return arr.filter((r): r is AuthRole => typeof r === 'string' && VALID_ROLES.has(r))
  } catch {
    return []
  }
}

export function authenticateRequest(
  db: DatabaseSync,
  headers: Record<string, string | string[] | undefined>,
  options: { requiredRoles?: AuthRole[]; expectedTenantId?: string; scope?: string; env?: ValidatedEnv } = {},
): AuthGuardResult {
  const env = options.env ?? getValidatedEnv()
  const authHeader = normalizeHeader(headers, 'authorization')
  const apiKeyHeader = normalizeHeader(headers, 'x-api-key')
  const cookieToken = parseSessionCookie(normalizeHeader(headers, 'cookie'))
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : undefined

  const names = Object.keys(headers).map(name => name.toLowerCase())
  const ambiguous = ['authorization', 'x-api-key', 'x-tenant-id', 'cookie'].some(name =>
    names.indexOf(name) !== names.lastIndexOf(name)) ||
    Object.entries(headers).some(([name, value]) =>
      ['authorization', 'x-api-key', 'x-tenant-id', 'cookie'].includes(name.toLowerCase()) &&
      Array.isArray(value) && value.length !== 1)
  const explicitCredential = names.includes('authorization') || names.includes('x-api-key')
  const conflicting = names.includes('authorization') && names.includes('x-api-key')
  const candidateToken = ambiguous || conflicting ? undefined
    : explicitCredential ? apiKeyHeader ?? bearerToken : cookieToken
  if (!candidateToken) {
    return {
      ok: false,
      statusCode: 401,
      code: 'UNAUTHENTICATED',
      message: 'Missing valid API key or signed session credential',
      headers: NO_STORE_HEADERS,
    }
  }

  let principal: VerifiedPrincipal | null = null
  let grantedScopes: readonly string[] = ['*']

  if (candidateToken.startsWith('r31s.')) {
    const verified = verifySessionSignature(candidateToken, env.TERA_RJ_AUTH_SIGNING_SECRET)
    if (verified) {
      const tokenHash = sha256Hex(candidateToken)
      const row = db.prepare(`
        SELECT id, tenant_id, actor_id, roles_json, revoked, expires_at
        FROM r31_sessions
        WHERE id = ? AND token_hash = ? AND revoked = 0
      `).get(verified.sid, tokenHash) as {
        id: string; tenant_id: string; actor_id: string; roles_json: string; revoked: number; expires_at: string
      } | undefined
      if (row && row.actor_id === verified.aid && row.tenant_id === verified.tid && Date.parse(row.expires_at) > Date.now()) {
        principal = {
          tenantId: row.tenant_id,
          actorId: row.actor_id,
          roles: parseRoles(row.roles_json),
          authMethod: 'session_token',
          keyOrSessionId: row.id,
        }
      }
    }
  } else if (candidateToken.startsWith('r31k_') && (apiKeyHeader || bearerToken)) {
    const lookupHash = sha256Hex(candidateToken)
    const row = db.prepare(`
      SELECT id, tenant_id, actor_id, roles_json, scopes_json, revoked, expires_at
      FROM r31_api_keys
      WHERE lookup_hash = ? AND revoked = 0
    `).get(lookupHash) as {
      id: string; tenant_id: string; actor_id: string; roles_json: string; scopes_json: string; revoked: number; expires_at: string | null
    } | undefined
    if (row && (row.expires_at === null || Date.parse(row.expires_at) > Date.now())) {
      let scopes: unknown
      try {
        scopes = JSON.parse(row.scopes_json)
      } catch {
        scopes = null
      }
      if (!Array.isArray(scopes) || !scopes.every(scope => typeof scope === 'string') ||
          !(scopes.includes('*') || (options.scope && scopes.includes(options.scope)))) {
        return { ok: false, statusCode: 403, code: 'FORBIDDEN_SCOPE', message: 'Credential does not grant this scope', headers: NO_STORE_HEADERS }
      }
      grantedScopes = scopes
      principal = {
        tenantId: row.tenant_id,
        actorId: row.actor_id,
        roles: parseRoles(row.roles_json),
        authMethod: 'api_key',
        keyOrSessionId: row.id,
      }
    }
  }

  if (!principal || !db.prepare("SELECT 1 FROM r31_tenants WHERE id = ? AND status = 'active'").get(principal.tenantId)) {
    return {
      ok: false,
      statusCode: 401,
      code: 'UNAUTHENTICATED',
      message: 'Invalid, expired, or revoked credential',
      headers: NO_STORE_HEADERS,
    }
  }

  const claimedTenant = normalizeHeader(headers, 'x-tenant-id')
  if (claimedTenant && claimedTenant !== principal.tenantId) {
    return {
      ok: false,
      statusCode: 403,
      code: 'TENANT_HEADER_MISMATCH',
      message: 'Tenant header does not match authenticated credential tenant',
      headers: NO_STORE_HEADERS,
    }
  }

  if (options.expectedTenantId && options.expectedTenantId !== principal.tenantId) {
    return {
      ok: false,
      statusCode: 403,
      code: 'TENANT_MISMATCH',
      message: 'Cross-tenant resource access denied',
      headers: NO_STORE_HEADERS,
    }
  }

  if (principal.roles.length === 0) {
    return {
      ok: false,
      statusCode: 403,
      code: 'FORBIDDEN_ROLE',
      message: 'Authenticated principal has no granted roles',
      headers: NO_STORE_HEADERS,
    }
  }

  if (options.requiredRoles && options.requiredRoles.length > 0) {
    const allowed = options.requiredRoles.some((r) => principal!.roles.includes(r))
    if (!allowed) {
      return {
        ok: false,
        statusCode: 403,
        code: 'FORBIDDEN_ROLE',
        message: `Requires one of roles: ${options.requiredRoles.join(', ')}`,
        headers: NO_STORE_HEADERS,
      }
    }
  }

  return { ok: true, principal, explicitCredential, scopes: grantedScopes, headers: NO_STORE_HEADERS }
}

export function requireAuthenticatedPrincipal(event: H3Event, roles: AuthRole[]) {
  setHeader(event, 'Cache-Control', 'private, no-store')
  try {
    const result = authenticateRequest(getDatabase(), getHeaders(event), { requiredRoles: roles })
    if (result.ok) return result
    return { ...result, error: { code: result.code, message: result.message } }
  } catch (error) {
    console.error('Feature authentication unavailable', error instanceof Error ? error.name : 'UnknownError')
    return {
      ok: false as const, statusCode: 503,
      error: { code: 'AUTH_UNAVAILABLE', message: 'Authentication storage or configuration is unavailable' },
    }
  }
}
