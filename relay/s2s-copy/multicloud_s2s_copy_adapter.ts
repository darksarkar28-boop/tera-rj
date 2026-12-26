import type { DatabaseSync } from 'node:sqlite'
import { MulticloudS2sCopyService } from './multicloud_s2s_copy_service.ts'

const serviceByDb = new WeakMap<DatabaseSync, MulticloudS2sCopyService>()

export function getMulticloudS2sCopyService(db: DatabaseSync): MulticloudS2sCopyService {
  const existing = serviceByDb.get(db)
  if (existing) return existing
  const created = new MulticloudS2sCopyService(db)
  serviceByDb.set(db, created)
  return created
}
