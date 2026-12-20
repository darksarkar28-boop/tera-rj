import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { FrozenSdkContractService } from './frozen_v1_0_openapi_grpc_typed_client_sdks_service.ts'

export function createFrozenSdkContractService(db: DatabaseSync): FrozenSdkContractService {
  return new FrozenSdkContractService(db)
}

export function getFrozenSdkContractService(): FrozenSdkContractService {
  return new FrozenSdkContractService(getDatabase())
}
