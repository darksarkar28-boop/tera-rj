import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { getValidatedEnv, type ValidatedEnv } from '../../server/utils/env.ts'
import { ExpiringEncryptedShareVaultsService } from './expiring_encrypted_share_vaults_r08_service.ts'

export function createExpiringEncryptedShareVaultsService(
  db: DatabaseSync,
  env: ValidatedEnv = getValidatedEnv(),
): ExpiringEncryptedShareVaultsService {
  return new ExpiringEncryptedShareVaultsService(db, env)
}

export function getExpiringEncryptedShareVaultsService(): ExpiringEncryptedShareVaultsService {
  return new ExpiringEncryptedShareVaultsService(getDatabase(), getValidatedEnv())
}
