import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { BatchImageExifScrubberService } from './batch_image_exif_scrubber_service.ts'

let cachedService: BatchImageExifScrubberService | null = null

export function getBatchImageExifScrubberService(db?: DatabaseSync): BatchImageExifScrubberService {
  if (db) return new BatchImageExifScrubberService(db)
  if (!cachedService) {
    cachedService = new BatchImageExifScrubberService(getDatabase())
  }
  return cachedService
}
