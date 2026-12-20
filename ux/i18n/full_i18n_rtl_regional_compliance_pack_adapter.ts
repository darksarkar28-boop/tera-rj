import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { I18nCompliancePackService } from './full_i18n_rtl_regional_compliance_pack_service.ts'

let cachedService: I18nCompliancePackService | null = null

export function getI18nCompliancePackService(db?: DatabaseSync): I18nCompliancePackService {
  if (db) return new I18nCompliancePackService(db)
  if (!cachedService) {
    cachedService = new I18nCompliancePackService(getDatabase())
  }
  return cachedService
}
