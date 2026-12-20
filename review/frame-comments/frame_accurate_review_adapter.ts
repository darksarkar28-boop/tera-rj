import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { FrameAccurateReviewService } from './frame_accurate_review_service.ts'

let cachedService: FrameAccurateReviewService | null = null

export function getFrameAccurateReviewService(db?: DatabaseSync): FrameAccurateReviewService {
  if (db) return new FrameAccurateReviewService(db)
  if (!cachedService) {
    cachedService = new FrameAccurateReviewService(getDatabase())
  }
  return cachedService
}
