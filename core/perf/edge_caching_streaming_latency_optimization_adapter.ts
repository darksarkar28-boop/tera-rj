import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { EdgeCachingPerfService } from './edge_caching_streaming_latency_optimization_service.ts'

export function createEdgeCachingPerfService(db: DatabaseSync): EdgeCachingPerfService {
  return new EdgeCachingPerfService(db)
}

export function getEdgeCachingPerfService(): EdgeCachingPerfService {
  return new EdgeCachingPerfService(getDatabase())
}
