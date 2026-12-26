import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { MultilingualTtsVoiceService } from './r02_multilingual_tts_r10_voice_command_mode_service.ts'

const instances = new WeakMap<DatabaseSync, MultilingualTtsVoiceService>()

export function getMultilingualTtsVoiceService(db?: DatabaseSync): MultilingualTtsVoiceService {
  const targetDb = db ?? getDatabase()
  const existing = instances.get(targetDb)
  if (existing) return existing
  const service = new MultilingualTtsVoiceService(targetDb)
  instances.set(targetDb, service)
  return service
}
