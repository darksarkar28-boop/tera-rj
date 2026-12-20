import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { AiManifestSummarizerService } from './ai_manifest_summarizer_service.ts'

let cachedService: AiManifestSummarizerService | null = null

export function getAiManifestSummarizerService(db?: DatabaseSync): AiManifestSummarizerService {
  if (db) return new AiManifestSummarizerService(db)
  if (!cachedService) {
    cachedService = new AiManifestSummarizerService(getDatabase())
  }
  return cachedService
}
