import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { StripeUsageMeteringService } from './stripe_usage_metering_self_serve_billing_service.ts'

export function createStripeUsageMeteringService(db: DatabaseSync): StripeUsageMeteringService {
  return new StripeUsageMeteringService(db)
}

export function getStripeUsageMeteringService(): StripeUsageMeteringService {
  return new StripeUsageMeteringService(getDatabase())
}
