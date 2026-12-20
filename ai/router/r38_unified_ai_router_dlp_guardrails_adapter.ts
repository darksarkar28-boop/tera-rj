import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { R38UnifiedAiRouterService } from './r38_unified_ai_router_dlp_guardrails_service.ts'

export function createR38UnifiedAiRouterService(db: DatabaseSync): R38UnifiedAiRouterService {
  return new R38UnifiedAiRouterService(db)
}

export function getR38UnifiedAiRouterService(): R38UnifiedAiRouterService {
  return new R38UnifiedAiRouterService(getDatabase())
}
