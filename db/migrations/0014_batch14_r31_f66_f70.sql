-- Batch 14 (R31-F66 .. R31-F70) normalized SQLite DDL migration
-- Part of #7 (R31-F66, R31-F67, R31-F68, R31-F69, R31-F70)

CREATE TABLE IF NOT EXISTS tera_rj_malware_hash_guard_f66 (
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
CREATE INDEX IF NOT EXISTS idx_f66_tenant_updated ON tera_rj_malware_hash_guard_f66(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_drm_tos_blocker_f67 (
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
CREATE INDEX IF NOT EXISTS idx_f67_tenant_updated ON tera_rj_drm_tos_blocker_f67(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_enterprise_sso_policy_f68 (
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
CREATE INDEX IF NOT EXISTS idx_f68_tenant_updated ON tera_rj_enterprise_sso_policy_f68(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_siem_gdpr_autopurge_f69 (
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
CREATE INDEX IF NOT EXISTS idx_f69_tenant_updated ON tera_rj_siem_gdpr_autopurge_f69(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_edge_transfer_api_f70 (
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
CREATE INDEX IF NOT EXISTS idx_f70_tenant_updated ON tera_rj_edge_transfer_api_f70(tenant_id, updated_at DESC);
