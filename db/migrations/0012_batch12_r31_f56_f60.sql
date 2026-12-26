-- Batch 12 (R31-F56 .. R31-F60) normalized SQLite DDL migration
-- Part of #7 (R31-F56, R31-F57, R31-F58, R31-F59, R31-F60)

CREATE TABLE IF NOT EXISTS tera_rj_branded_portals_f56 (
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
CREATE INDEX IF NOT EXISTS idx_f56_tenant_updated ON tera_rj_branded_portals_f56(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_embedded_upload_widgets_f57 (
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
CREATE INDEX IF NOT EXISTS idx_f57_tenant_updated ON tera_rj_embedded_upload_widgets_f57(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_frame_review_comments_f58 (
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
CREATE INDEX IF NOT EXISTS idx_f58_tenant_updated ON tera_rj_frame_review_comments_f58(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_pay_to_download_gates_f59 (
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
CREATE INDEX IF NOT EXISTS idx_f59_tenant_updated ON tera_rj_pay_to_download_gates_f59(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_download_audit_receipts_f60 (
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
CREATE INDEX IF NOT EXISTS idx_f60_tenant_updated ON tera_rj_download_audit_receipts_f60(tenant_id, updated_at DESC);
