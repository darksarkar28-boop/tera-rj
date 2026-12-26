import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { DmcaSafeHarborLedgerService } from './dmca_safeharbor_ledger_service.ts'

let cachedService: DmcaSafeHarborLedgerService | null = null

export function getDmcaSafeHarborLedgerService(db?: DatabaseSync): DmcaSafeHarborLedgerService {
  if (db) return new DmcaSafeHarborLedgerService(db)
  if (!cachedService) {
    cachedService = new DmcaSafeHarborLedgerService(getDatabase())
  }
  return cachedService
}
