import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { EmbeddedAnalyticsService } from './r37_embedded_analytics_executive_dashboards_service.ts'

export function createEmbeddedAnalyticsService(db: DatabaseSync): EmbeddedAnalyticsService {
  return new EmbeddedAnalyticsService(db)
}

export function getEmbeddedAnalyticsService(): EmbeddedAnalyticsService {
  return new EmbeddedAnalyticsService(getDatabase())
}
