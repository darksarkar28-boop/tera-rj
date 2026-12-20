import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { EmbeddedUploadWidgetService } from './embedded_upload_widget_service.ts'

let cachedService: EmbeddedUploadWidgetService | null = null

export function getEmbeddedUploadWidgetService(db?: DatabaseSync): EmbeddedUploadWidgetService {
  if (db) return new EmbeddedUploadWidgetService(db)
  if (!cachedService) {
    cachedService = new EmbeddedUploadWidgetService(getDatabase())
  }
  return cachedService
}
