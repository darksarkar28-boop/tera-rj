import { defineEventHandler } from 'h3'
import { handleWorkspace } from '../../../utils/workspaceSession.ts'

export default defineEventHandler(event => handleWorkspace(event, true, Object.keys(useAppConfig().r31WorkspaceFeatures)))
