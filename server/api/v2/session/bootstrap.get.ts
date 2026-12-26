import { defineEventHandler } from 'h3'
import { handleWorkspace } from '../../../utils/workspaceSession.ts'

export default defineEventHandler(event => handleWorkspace(event, false, Object.keys(useAppConfig().r31WorkspaceFeatures)))
