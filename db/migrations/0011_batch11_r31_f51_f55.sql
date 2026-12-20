-- Batch 11 (R31-F51 .. R31-F55) normalized SQLite DDL migration
-- Part of #7 (R31-F51, R31-F52, R31-F53, R31-F54, R31-F55)

CREATE TABLE IF NOT EXISTS tera_rj_oauth_drive_accel_f51 (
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
CREATE INDEX IF NOT EXISTS idx_f51_tenant_updated ON tera_rj_oauth_drive_accel_f51(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_multicloud_s2s_copy_f52 (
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
CREATE INDEX IF NOT EXISTS idx_f52_tenant_updated ON tera_rj_multicloud_s2s_copy_f52(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_signed_ephemeral_links_f53 (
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
CREATE INDEX IF NOT EXISTS idx_f53_tenant_updated ON tera_rj_signed_ephemeral_links_f53(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_regional_edge_cache_f54 (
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
CREATE INDEX IF NOT EXISTS idx_f54_tenant_updated ON tera_rj_regional_edge_cache_f54(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_r13_deeplink_handoff_f55 (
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
CREATE INDEX IF NOT EXISTS idx_f55_tenant_updated ON tera_rj_r13_deeplink_handoff_f55(tenant_id, updated_at DESC);
