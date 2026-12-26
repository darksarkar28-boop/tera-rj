import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { FeatureFlagsRolloutService } from './r16_feature_flags_controlled_rollout_sdk_service.ts'

export function createFeatureFlagsRolloutService(db: DatabaseSync): FeatureFlagsRolloutService {
  return new FeatureFlagsRolloutService(db)
}

export function getFeatureFlagsRolloutService(): FeatureFlagsRolloutService {
  return new FeatureFlagsRolloutService(getDatabase())
}
