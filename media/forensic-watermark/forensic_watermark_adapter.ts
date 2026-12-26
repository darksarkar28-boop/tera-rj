import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { ForensicWatermarkService } from './forensic_watermark_service.ts'

let cachedService: ForensicWatermarkService | null = null

export function getForensicWatermarkService(db?: DatabaseSync): ForensicWatermarkService {
  if (db) return new ForensicWatermarkService(db)
  if (!cachedService) {
    cachedService = new ForensicWatermarkService(getDatabase())
  }
  return cachedService
}
