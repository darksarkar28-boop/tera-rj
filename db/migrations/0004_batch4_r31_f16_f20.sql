-- Batch 4 (R31-F16 .. R31-F20) normalized SQLite DDL migration
-- Part of #6 (R31-F16, R31-F17, R31-F18, R31-F19, R31-F20)

CREATE TABLE IF NOT EXISTS tera_rj_api_key_grants_f16 (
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
CREATE INDEX IF NOT EXISTS idx_f16_tenant_updated ON tera_rj_api_key_grants_f16(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_storage_partition_catalog_f17 (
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
CREATE INDEX IF NOT EXISTS idx_f17_tenant_updated ON tera_rj_storage_partition_catalog_f17(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_security_audit_ledger_f18 (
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
CREATE INDEX IF NOT EXISTS idx_f18_tenant_updated ON tera_rj_security_audit_ledger_f18(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_onboarding_progress_f19 (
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
CREATE INDEX IF NOT EXISTS idx_f19_tenant_updated ON tera_rj_onboarding_progress_f19(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_billing_entitlements_f20 (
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
CREATE INDEX IF NOT EXISTS idx_f20_tenant_updated ON tera_rj_billing_entitlements_f20(tenant_id, updated_at DESC);
