import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import {
  MobileFirstPwaStreamPlayerService,
  type F07ServiceOptions,
} from './mobile_first_pwa_stream_player_service.ts'

let cachedDb: DatabaseSync | null = null
let cachedService: MobileFirstPwaStreamPlayerService | null = null

export function createMobileFirstPwaStreamPlayerService(
  db: DatabaseSync,
  options?: F07ServiceOptions,
): MobileFirstPwaStreamPlayerService {
  return new MobileFirstPwaStreamPlayerService(db, options)
}

export function getMobileFirstPwaStreamPlayerService(): MobileFirstPwaStreamPlayerService {
  const db = getDatabase()
  if (cachedService && cachedDb === db) return cachedService
  cachedDb = db
  cachedService = createMobileFirstPwaStreamPlayerService(db)
  return cachedService
}
