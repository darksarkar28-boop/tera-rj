import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import {
  SubtitleStemUtilityService,
  verifySubtitleDigest,
  type F50ServiceResult,
} from './browser_subtitle_waveform_stem_service.ts'

export { SubtitleStemUtilityService, verifySubtitleDigest }
export type { F50ServiceResult }

let cachedDb: DatabaseSync | null = null
let cachedService: SubtitleStemUtilityService | null = null

export function getSubtitleStemUtilityService(db?: DatabaseSync): SubtitleStemUtilityService {
  const targetDb = db ?? getDatabase()
  if (!cachedService || cachedDb !== targetDb) {
    cachedDb = targetDb
    cachedService = new SubtitleStemUtilityService(targetDb)
  }
  return cachedService
}

export function resetSubtitleStemUtilityService(): void {
  cachedDb = null
  cachedService = null
}
