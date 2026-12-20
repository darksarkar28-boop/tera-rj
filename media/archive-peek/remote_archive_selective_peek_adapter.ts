import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import {
  RemoteArchivePeekService,
  verifyArchiveManifest,
  type F47ServiceResult,
  type RemoteArchivePeekOptions,
} from './remote_archive_selective_peek_service.ts'

export {
  RemoteArchivePeekService,
  verifyArchiveManifest,
  type F47ServiceResult,
}

let singletonDb: DatabaseSync | null = null
let singletonService: RemoteArchivePeekService | null = null

export function createRemoteArchivePeekService(
  db: DatabaseSync,
  options?: RemoteArchivePeekOptions,
): RemoteArchivePeekService {
  return new RemoteArchivePeekService(db, options)
}

export function getRemoteArchivePeekService(db?: DatabaseSync): RemoteArchivePeekService {
  const resolvedDb = db ?? getDatabase()
  if (singletonService && singletonDb === resolvedDb) {
    return singletonService
  }
  singletonDb = resolvedDb
  singletonService = createRemoteArchivePeekService(resolvedDb)
  return singletonService
}
