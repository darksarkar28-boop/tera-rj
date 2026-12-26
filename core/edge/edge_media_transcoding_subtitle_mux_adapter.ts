import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import {
  EdgeTranscodingMuxService,
  type EdgeTranscodingMuxOptions,
} from './edge_media_transcoding_subtitle_mux_service.ts'

let singletonDb: DatabaseSync | null = null
let singletonService: EdgeTranscodingMuxService | null = null

export function createEdgeTranscodingMuxService(
  db: DatabaseSync,
  options?: EdgeTranscodingMuxOptions,
): EdgeTranscodingMuxService {
  return new EdgeTranscodingMuxService(db, options)
}

export function getEdgeTranscodingMuxService(): EdgeTranscodingMuxService {
  const db = getDatabase()
  if (singletonService && singletonDb === db) {
    return singletonService
  }
  singletonDb = db
  singletonService = createEdgeTranscodingMuxService(db)
  return singletonService
}
