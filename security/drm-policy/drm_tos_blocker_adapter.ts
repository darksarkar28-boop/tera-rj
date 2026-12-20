import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { DrmTosBlockerService } from './drm_tos_blocker_service.ts'

let cachedService: DrmTosBlockerService | null = null

export function getDrmTosBlockerService(db?: DatabaseSync): DrmTosBlockerService {
  if (db) return new DrmTosBlockerService(db)
  if (!cachedService) {
    cachedService = new DrmTosBlockerService(getDatabase())
  }
  return cachedService
}
