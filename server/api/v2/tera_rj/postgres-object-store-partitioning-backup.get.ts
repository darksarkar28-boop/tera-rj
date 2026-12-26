import { defineEventHandler, getHeaders, getQuery, setHeader, setResponseStatus } from 'h3'
import { getStoragePartitionBackupService } from '../../../../db/storage/postgres_object_store_partitioning_backup_adapter.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { getDatabase } from '../../../utils/db.ts'

export default defineEventHandler((event) => {
  setHeader(event, 'Cache-Control', 'no-store')
  const auth = authenticateRequest(getDatabase(), getHeaders(event), { requiredRoles: ['admin', 'writer', 'reader'] })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { ok: false, error: { code: auth.code, message: auth.message } }
  }
  const q = getQuery(event)
  const id = typeof q.id === 'string' && q.id.trim() ? q.id.trim() : undefined
  const result = getStoragePartitionBackupService().getOrList(auth.principal, id)
  setResponseStatus(event, result.statusCode)
  return result
})
