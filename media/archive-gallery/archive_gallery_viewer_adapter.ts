import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { ArchiveGalleryViewerService } from './archive_gallery_viewer_service.ts'

let cachedService: ArchiveGalleryViewerService | null = null

export function getArchiveGalleryViewerService(db?: DatabaseSync): ArchiveGalleryViewerService {
  if (db) return new ArchiveGalleryViewerService(db)
  if (!cachedService) {
    cachedService = new ArchiveGalleryViewerService(getDatabase())
  }
  return cachedService
}
