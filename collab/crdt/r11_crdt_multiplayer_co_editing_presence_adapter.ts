import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { CrdtMultiplayerService } from './r11_crdt_multiplayer_co_editing_presence_service.ts'

export function createCrdtMultiplayerService(db: DatabaseSync): CrdtMultiplayerService {
  return new CrdtMultiplayerService(db)
}

export function getCrdtMultiplayerService(): CrdtMultiplayerService {
  return new CrdtMultiplayerService(getDatabase())
}
