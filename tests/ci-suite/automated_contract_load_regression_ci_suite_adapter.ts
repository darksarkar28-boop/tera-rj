import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { AutomatedCiSuiteService } from './automated_contract_load_regression_ci_suite_service.ts'

export function createAutomatedCiSuiteService(db: DatabaseSync): AutomatedCiSuiteService {
  return new AutomatedCiSuiteService(db)
}

export function getAutomatedCiSuiteService(): AutomatedCiSuiteService {
  return new AutomatedCiSuiteService(getDatabase())
}
