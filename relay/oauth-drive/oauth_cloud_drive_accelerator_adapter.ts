import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { OauthCloudDriveAcceleratorService } from './oauth_cloud_drive_accelerator_service.ts'

let cachedService: OauthCloudDriveAcceleratorService | null = null

export function getOauthCloudDriveAcceleratorService(db?: DatabaseSync): OauthCloudDriveAcceleratorService {
  if (db) return new OauthCloudDriveAcceleratorService(db)
  if (!cachedService) {
    cachedService = new OauthCloudDriveAcceleratorService(getDatabase())
  }
  return cachedService
}
