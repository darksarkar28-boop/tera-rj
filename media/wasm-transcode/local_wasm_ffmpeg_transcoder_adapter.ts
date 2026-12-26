import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import {
  WasmTranscodeService,
  verifyTranscodeReceipt,
  type F46ServiceResult,
} from './local_wasm_ffmpeg_transcoder_service.ts'

export { WasmTranscodeService, verifyTranscodeReceipt, type F46ServiceResult }

let cachedService: WasmTranscodeService | null = null

export function getWasmTranscodeService(db?: DatabaseSync): WasmTranscodeService {
  if (db) return new WasmTranscodeService(db)
  if (!cachedService) {
    cachedService = new WasmTranscodeService(getDatabase())
  }
  return cachedService
}
