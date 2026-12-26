import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { TypedMcpServerService } from './typed_mcp_server_tool_schema_contract_service.ts'

export function createTypedMcpServerService(db: DatabaseSync): TypedMcpServerService {
  return new TypedMcpServerService(db)
}

export function getTypedMcpServerService(): TypedMcpServerService {
  return new TypedMcpServerService(getDatabase())
}
