-- Keep private settings separate from tenant-visible F38 service records.
CREATE TABLE r31_workspace_settings (
  tenant_id TEXT NOT NULL REFERENCES r31_tenants(id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  high_contrast INTEGER NOT NULL CHECK (high_contrast IN (0, 1)),
  home_route TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, actor_id)
);

CREATE TABLE r31_bootstrap_limits (
  tenant_id TEXT PRIMARY KEY REFERENCES r31_tenants(id) ON DELETE CASCADE,
  credits REAL NOT NULL CHECK (credits BETWEEN 0 AND 60),
  last_refill_ms INTEGER NOT NULL
);

CREATE INDEX r31_actor_audit ON r31_audit_events(tenant_id, actor_id, created_at);
