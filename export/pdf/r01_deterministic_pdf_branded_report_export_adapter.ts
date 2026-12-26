import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { DeterministicPdfExportService } from './r01_deterministic_pdf_branded_report_export_service.ts'

export function createDeterministicPdfExportService(db: DatabaseSync): DeterministicPdfExportService {
  return new DeterministicPdfExportService(db)
}

export function getDeterministicPdfExportService(): DeterministicPdfExportService {
  return new DeterministicPdfExportService(getDatabase())
}
