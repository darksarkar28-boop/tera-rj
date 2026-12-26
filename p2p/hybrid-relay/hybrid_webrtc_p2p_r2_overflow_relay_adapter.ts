import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { HybridWebRtcRelayService } from './hybrid_webrtc_p2p_r2_overflow_relay_service.ts'

const serviceByDb = new WeakMap<DatabaseSync, HybridWebRtcRelayService>()

export function getHybridWebRtcRelayService(db?: DatabaseSync): HybridWebRtcRelayService {
  const resolvedDb = db ?? getDatabase()
  const cached = serviceByDb.get(resolvedDb)
  if (cached) return cached
  const service = new HybridWebRtcRelayService(resolvedDb)
  serviceByDb.set(resolvedDb, service)
  return service
}
