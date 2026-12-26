-- Batch 2 (R31-F06 .. R31-F10) normalized SQLite DDL migration
-- Part of #6 (R31-F06, R31-F07, R31-F08, R31-F09, R31-F10)

CREATE TABLE IF NOT EXISTS tera_rj_core_f06_state_f06 (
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
CREATE INDEX IF NOT EXISTS idx_f06_tenant_updated ON tera_rj_core_f06_state_f06(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_core_f07_state_f07 (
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
CREATE INDEX IF NOT EXISTS idx_f07_tenant_updated ON tera_rj_core_f07_state_f07(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_core_f08_state_f08 (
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
CREATE INDEX IF NOT EXISTS idx_f08_tenant_updated ON tera_rj_core_f08_state_f08(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_reliability_incidents_f09 (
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
CREATE INDEX IF NOT EXISTS idx_f09_tenant_updated ON tera_rj_reliability_incidents_f09(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_ai_routing_traces_f10 (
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
CREATE INDEX IF NOT EXISTS idx_f10_tenant_updated ON tera_rj_ai_routing_traces_f10(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tera_rj_f09_rebac_tuples (
  tuple_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  deleted_at TEXT,
  UNIQUE(tenant_id, resource_type, resource_id, relation, subject_type, subject_id)
);
CREATE INDEX IF NOT EXISTS idx_f09_tuples_lookup ON tera_rj_f09_rebac_tuples(tenant_id, resource_type, resource_id, subject_id);

CREATE TABLE IF NOT EXISTS tera_rj_f09_outbox_events (
  event_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  dispatched_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_f09_outbox_tenant ON tera_rj_f09_outbox_events(tenant_id, created_at DESC);
