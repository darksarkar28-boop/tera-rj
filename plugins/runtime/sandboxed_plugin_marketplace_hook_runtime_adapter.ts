import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { SandboxedPluginRuntimeService } from './sandboxed_plugin_marketplace_hook_runtime_service.ts'

let cachedService: SandboxedPluginRuntimeService | null = null

export function getSandboxedPluginRuntimeService(db?: DatabaseSync): SandboxedPluginRuntimeService {
  if (db) return new SandboxedPluginRuntimeService(db)
  if (!cachedService) {
    cachedService = new SandboxedPluginRuntimeService(getDatabase())
  }
  return cachedService
}
