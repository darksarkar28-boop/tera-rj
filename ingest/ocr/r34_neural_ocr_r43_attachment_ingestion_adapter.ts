import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { NeuralOcrIngestionService } from './r34_neural_ocr_r43_attachment_ingestion_service.ts'

let singletonInstance: NeuralOcrIngestionService | null = null
let singletonDb: DatabaseSync | null = null

export function getNeuralOcrIngestionService(db?: DatabaseSync): NeuralOcrIngestionService {
  const targetDb = db ?? getDatabase()
  if (!singletonInstance || singletonDb !== targetDb) {
    singletonDb = targetDb
    singletonInstance = new NeuralOcrIngestionService(targetDb)
  }
  return singletonInstance
}
