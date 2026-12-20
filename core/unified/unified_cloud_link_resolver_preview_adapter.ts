import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { UnifiedCloudLinkResolverPreviewService } from './unified_cloud_link_resolver_preview_service.ts'

let singleton: UnifiedCloudLinkResolverPreviewService | null = null

export function createUnifiedCloudLinkResolverPreviewService(db: DatabaseSync): UnifiedCloudLinkResolverPreviewService {
  return new UnifiedCloudLinkResolverPreviewService(db)
}

export function getUnifiedCloudLinkResolverPreviewService(): UnifiedCloudLinkResolverPreviewService {
  if (!singleton) {
    singleton = new UnifiedCloudLinkResolverPreviewService(getDatabase())
  }
  return singleton
}

export function resetUnifiedCloudLinkResolverPreviewService(): void {
  singleton = null
}
