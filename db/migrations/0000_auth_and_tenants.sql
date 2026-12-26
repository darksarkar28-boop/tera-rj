-- Phase 0 Foundation: Tenants, API Keys (SHA-256 lookup_hash), Sessions, Audit Events
CREATE TABLE IF NOT EXISTS r31_tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS r31_api_keys (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  lookup_hash TEXT NOT NULL UNIQUE,
  roles_json TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (tenant_id) REFERENCES r31_tenants(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_r31_api_keys_tenant ON r31_api_keys(tenant_id);
CREATE INDEX IF NOT EXISTS idx_r31_api_keys_lookup ON r31_api_keys(lookup_hash);

CREATE TABLE IF NOT EXISTS r31_sessions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  roles_json TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (tenant_id) REFERENCES r31_tenants(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_r31_sessions_tenant ON r31_sessions(tenant_id);

CREATE TABLE IF NOT EXISTS r31_audit_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  checksum TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_r31_audit_events_tenant ON r31_audit_events(tenant_id, created_at);
