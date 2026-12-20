-- Batch 7 (R31-F31 .. R31-F35) normalized SQLite DDL migration
-- Part of #6 (R31-F31, R31-F32, R31-F33, R31-F34, R31-F35)

CREATE TABLE IF NOT EXISTS tera_rj_deployment_release_meta_f31 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  transitions_json TEXT NOT NULL,
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_f31_tenant_updated ON tera_rj_deployment_release_meta_f31(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_installed_extensions_f32 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  transitions_json TEXT NOT NULL,
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_f32_tenant_updated ON tera_rj_installed_extensions_f32(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_i18n_override_bundles_f33 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  transitions_json TEXT NOT NULL,
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_f33_tenant_updated ON tera_rj_i18n_override_bundles_f33(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_mobile_sync_cursors_f34 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  transitions_json TEXT NOT NULL,
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_f34_tenant_updated ON tera_rj_mobile_sync_cursors_f34(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_autonomous_agent_runs_f35 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  payload_json TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  transitions_json TEXT NOT NULL,
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_f35_tenant_updated ON tera_rj_autonomous_agent_runs_f35(tenant_id, updated_at DESC);
