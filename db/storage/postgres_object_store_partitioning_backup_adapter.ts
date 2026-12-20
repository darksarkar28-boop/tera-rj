import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { StoragePartitionBackupService } from './postgres_object_store_partitioning_backup_service.ts'

export function createStoragePartitionBackupService(db: DatabaseSync): StoragePartitionBackupService {
  return new StoragePartitionBackupService(db)
}

export function getStoragePartitionBackupService(): StoragePartitionBackupService {
  return new StoragePartitionBackupService(getDatabase())
}
