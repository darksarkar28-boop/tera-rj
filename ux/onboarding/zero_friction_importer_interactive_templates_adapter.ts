import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { OnboardingImporterService } from './zero_friction_importer_interactive_templates_service.ts'

export function createOnboardingImporterService(db: DatabaseSync): OnboardingImporterService {
  return new OnboardingImporterService(db)
}

export function getOnboardingImporterService(): OnboardingImporterService {
  return new OnboardingImporterService(getDatabase())
}
