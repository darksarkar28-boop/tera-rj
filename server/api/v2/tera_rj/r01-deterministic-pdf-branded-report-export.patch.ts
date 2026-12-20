import { defineEventHandler, getHeader, getHeaders, getQuery, readBody, setHeader, setResponseStatus } from 'h3'
import { getDeterministicPdfExportService } from '../../../../export/pdf/r01_deterministic_pdf_branded_report_export_adapter.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { getDatabase } from '../../../utils/db.ts'

export default defineEventHandler(async (event) => {
  setHeader(event, 'Cache-Control', 'no-store')
  const auth = authenticateRequest(getDatabase(), getHeaders(event), { requiredRoles: ['admin', 'writer'] })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { ok: false, error: { code: auth.code, message: auth.message } }
  }
  const q = getQuery(event)
  const id = typeof q.id === 'string' ? q.id.trim() : ''
  if (!id) {
    setResponseStatus(event, 400)
    return { ok: false, error: { code: 'MISSING_ID', message: 'Query parameter id is required' } }
  }
  const body = await readBody(event).catch(() => null)
  const result = getDeterministicPdfExportService().updateExportJob(
    auth.principal,
    id,
    body,
    getHeader(event, 'x-correlation-id'),
  )
  setResponseStatus(event, result.statusCode)
  return result
})
