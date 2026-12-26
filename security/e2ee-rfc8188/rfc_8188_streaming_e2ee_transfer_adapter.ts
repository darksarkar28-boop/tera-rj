import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { Rfc8188E2eeTransferService } from './rfc_8188_streaming_e2ee_transfer_service.ts'

export function getRfc8188E2eeTransferService(db?: DatabaseSync): Rfc8188E2eeTransferService {
  return new Rfc8188E2eeTransferService(db ?? getDatabase())
}
