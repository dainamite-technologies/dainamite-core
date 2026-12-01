import { createHash } from 'node:crypto'
import { seedPriceAdjustmentDefaults } from './lib/priceAdjustmentDefaults'
import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'

type SchedulerLike = { register: (registration: Record<string, unknown>) => Promise<void> }
type ContainerLike = { resolve: (name: string) => unknown; hasRegistration?: (name: string) => boolean }

/** Stable id per organization, so re-running setup updates the same schedule. */
export function statusScheduleId(organizationId: string): string {
  const hex = createHash('sha256').update(`cpq:inventory-status-schedule:${organizationId}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/**
 * Review #3: the daily job that applies scheduled subscription status changes
 * and ends stops on their end date (`workers/apply-scheduled-statuses.ts`).
 * Skipped when the scheduler module is not installed.
 */
export async function registerStatusSchedule(container: ContainerLike | undefined, tenantId: string, organizationId: string): Promise<void> {
  if (!container || typeof container.hasRegistration !== 'function' || !container.hasRegistration('schedulerService')) return
  try {
    const scheduler = container.resolve('schedulerService') as SchedulerLike
    await scheduler.register({
      id: statusScheduleId(organizationId),
      name: 'CPQ subscription status dates',
      description: 'Applies scheduled pause / suspend / grace / terminate actions and resumes stops on their end date, every day at 00:15 UTC.',
      scopeType: 'organization',
      organizationId,
      tenantId,
      scheduleType: 'cron',
      scheduleValue: '15 0 * * *',
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: 'cpq-inventory-status-schedule',
      targetPayload: { scope: { tenantId, organizationId } },
      sourceType: 'module',
      sourceModule: 'cpq',
      isEnabled: true,
    })
  } catch (err) {
    console.warn('[cpq] could not register the subscription status schedule', err instanceof Error ? err.message : err)
  }
}

/**
 * CPQ module setup. After XD-276 the cpq module ships with NO customer
 * demo data — that lives in app-level demo modules (`src/modules/demo_<x>/`)
 * which register use-case bundles via `cpq/lib/seeds/api.ts`. This keeps
 * `@dainamite/cpq` clean of vertical-specific seeds when it extracts to a
 * standalone npm package per SPEC-001.
 *
 * What still lives here:
 *   - `defaultRoleFeatures` — required for any tenant that has cpq enabled
 *   - structural defaults (price adjustment reasons and rollout toggle)
 *   - the daily subscription status job's schedule (`registerStatusSchedule`)
 *
 * What used to live here and moved out:
 *   - GIX product/pricing/charge/rule/bundle/wizard seed → `src/modules/demo_gix/`
 *   - Acme/Globex demo customers + quotes → `src/modules/demo_gix/seeds/examples.ts`
 *   - GIX wizard definition → `src/modules/demo_gix/seeds/wizards.ts`
 */
export const setup: ModuleSetupConfig = {
  async seedDefaults({ em, tenantId, organizationId, container }) {
    if (tenantId && organizationId) {
      await seedPriceAdjustmentDefaults(em, { tenantId, organizationId })
      await registerStatusSchedule(container as ContainerLike | undefined, tenantId, organizationId)
    }
  },
  defaultRoleFeatures: {
    admin: [
      'cpq.quotes.view',
      'cpq.quotes.manage',
      'cpq.quotes.adjust_price',
      'cpq.pricing.view',
      'cpq.pricing.manage',
      'cpq.products.view',
      'cpq.products.manage',
      'cpq.specifications.view',
      'cpq.specifications.manage',
      'cpq.offerings.view',
      'cpq.offerings.manage',
      'cpq.wizards.view',
      'cpq.wizards.manage',
      'cpq.inventory.view',
      'cpq.inventory.manage',
      'cpq.orders.view',
      'cpq.orders.manage',
      // XD-250 ARC features — admins can drive every ARC flow.
      'cpq.arc.amend.manage',
      'cpq.arc.renew.manage',
      'cpq.arc.cancel.manage',
      'cpq.arc.changelog.view',
    ],
    employee: [
      'cpq.quotes.view',
      'cpq.quotes.manage',
      'cpq.quotes.adjust_price',
      'cpq.pricing.view',
      'cpq.products.view',
      'cpq.specifications.view',
      'cpq.offerings.view',
      'cpq.wizards.view',
      'cpq.inventory.view',
      'cpq.orders.view',
      // XD-250 ARC: anyone with cpq.quotes.manage drives ARC quotes.
      'cpq.arc.amend.manage',
      'cpq.arc.renew.manage',
      'cpq.arc.cancel.manage',
      'cpq.arc.changelog.view',
    ],
  },
}

export default setup
