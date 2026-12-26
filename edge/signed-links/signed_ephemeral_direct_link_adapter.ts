import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { SignedEphemeralDirectLinkService } from './signed_ephemeral_direct_link_service.ts'

let cachedService: SignedEphemeralDirectLinkService | null = null

export function getSignedEphemeralDirectLinkService(db?: DatabaseSync): SignedEphemeralDirectLinkService {
  if (db) return new SignedEphemeralDirectLinkService(db)
  if (!cachedService) {
    cachedService = new SignedEphemeralDirectLinkService(getDatabase())
  }
  return cachedService
}
