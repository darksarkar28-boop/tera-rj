import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { R13DownloadPipeService } from './r13_resumable_high_speed_download_pipe_service.ts'

let cachedDb: DatabaseSync | null = null
let cachedService: R13DownloadPipeService | null = null

export function createR13DownloadPipeService(db: DatabaseSync): R13DownloadPipeService {
  return new R13DownloadPipeService(db)
}

export function getR13DownloadPipeService(): R13DownloadPipeService {
  const db = getDatabase()
  if (cachedService && cachedDb === db) {
    return cachedService
  }
  cachedDb = db
  cachedService = createR13DownloadPipeService(db)
  return cachedService
}
