import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { SsoScimAuditService } from './sso_saml_oidc_scim_immutable_audit_log_service.ts'

let cachedService: SsoScimAuditService | null = null

export function getSsoScimAuditService(db?: DatabaseSync): SsoScimAuditService {
  if (db) return new SsoScimAuditService(db)
  if (!cachedService) {
    cachedService = new SsoScimAuditService(getDatabase())
  }
  return cachedService
}
