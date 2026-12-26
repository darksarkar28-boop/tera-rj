import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { McpFileUtilityService } from './mcp_file_utility_service.ts'

let cachedService: McpFileUtilityService | null = null

export function getMcpFileUtilityService(db?: DatabaseSync): McpFileUtilityService {
  if (db) return new McpFileUtilityService(db)
  if (!cachedService) {
    cachedService = new McpFileUtilityService(getDatabase())
  }
  return cachedService
}
