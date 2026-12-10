import type { AwilixContainer } from 'awilix'
import type { MutationGuard, MutationGuardInput, MutationGuardResult } from '@open-mercato/shared/lib/crud/mutation-guard-registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isActivationBlocked, type EarliestActivation } from '../lib/earliestActivation'
import { todayIsoDate } from '../lib/orderSetupResolution'
import type { CpqBillingOrderSetupService } from '../services/orderSetupService'

/**
 * Mutation guards of the CPQ → Billing connector (auto-discovered from
 * `data/guards.ts`, registered in `.mercato/generated/guards.generated.ts`).
 *
 * `activation-before-billing-start` — spec
 * `2026-11-16-billing-operator-polish-and-bill-cycle-day` Part 2, D11 / 6c.
 * CPQ's activate route runs the guards with resource kind `cpq.order`,
 * operation `update` and payload `{ action: 'activate', orderId,
 * activationDate?, effectiveDate? }`. An `amend` / `cancel` order ends
 * billing items when it takes effect, so taking effect before billing of a
 * target subscription has started is rejected with 422 and the earliest
 * possible date. CPQ stays unaware of billing; this guard owns the rule.
 *
 * The day compared is the amend `effectiveDate` when the payload carries one
 * (spec `2026-12-10-cpq-dated-fulfillment-operations` CA2, UC-C5: an
 * amendment chosen to take effect on a later day), otherwise today: a cancel
 * order and an undated amendment take effect on activation. The payload's
 * `activationDate` (new sales, UC-C1) is not read: new sales have no
 * constraint.
 */

export const ACTIVATION_BEFORE_BILLING_START_CODE = 'cpq_billing_connector.activation_before_billing_start'

export type ActivationGuardDeps = {
  /** The request container (resolves `cpqBillingOrderSetupService`). */
  container: () => Promise<Pick<AwilixContainer, 'resolve'>>
  /** Today as YYYY-MM-DD (UTC — the same calendar CPQ derives the effective date from). */
  today: () => string
  /** Request-locale translator for the error message. */
  translate: () => Promise<GuardTranslate>
}

type GuardTranslate = (key: string, fallback: string, params?: Record<string, string>) => string

const defaultDeps: ActivationGuardDeps = {
  container: () => createRequestContainer(),
  today: todayIsoDate,
  translate: async () => (await resolveTranslations()).translate,
}

function blockedResult(
  earliest: EarliestActivation,
  translate: GuardTranslate,
  effectiveDate: string | null,
): MutationGuardResult {
  const error = effectiveDate
    ? translate(
        'cpq_billing_connector.errors.effectiveDateBeforeBillingStart',
        'This amendment can take effect from {date}, when billing for {item} starts. Its effective date {effectiveDate} is earlier: choose {date} or later on the quote or when activating.',
        { date: earliest.date, item: earliest.itemDescription, effectiveDate },
      )
    : translate(
        'cpq_billing_connector.errors.activationBeforeBillingStart',
        'This order can be activated from {date}, when billing for {item} starts. Activating earlier is blocked.',
        { date: earliest.date, item: earliest.itemDescription },
      )
  return {
    ok: false,
    status: 422,
    body: {
      error,
      code: ACTIVATION_BEFORE_BILLING_START_CODE,
      earliestActivationDate: earliest.date,
      subscriptionId: earliest.subscriptionId,
      ...(effectiveDate ? { effectiveDate } : {}),
    },
  }
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/

/** The amend effective date of the guard payload (CA2), or null when absent or malformed. */
export function payloadEffectiveDate(payload: Record<string, unknown>): string | null {
  const value = payload.effectiveDate
  return typeof value === 'string' && ISO_DAY.test(value) ? value : null
}

export function createActivationGuard(deps: ActivationGuardDeps = defaultDeps): MutationGuard {
  return {
    id: 'cpq_billing_connector.activation-before-billing-start',
    targetEntity: 'cpq.order',
    operations: ['update'],
    priority: 50,
    async validate(input: MutationGuardInput): Promise<MutationGuardResult> {
      const payload = input.mutationPayload ?? {}
      if (payload.action !== 'activate') return { ok: true }
      const orderId = typeof payload.orderId === 'string' && payload.orderId ? payload.orderId : input.resourceId
      if (!orderId || !input.organizationId) return { ok: true }
      const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
      let earliest: EarliestActivation | null
      try {
        const container = await deps.container()
        const service = container.resolve('cpqBillingOrderSetupService') as CpqBillingOrderSetupService
        earliest = await service.resolveEarliestActivationForOrder(scope, orderId)
      } catch (err) {
        // A missing order is CPQ's 404 to report; the route runs next and
        // answers it. Any other read failure fails open and is logged — the
        // subscribers still clamp end dates to `billStartDate − 1`, so an
        // early activation cannot end an item before it starts.
        if ((err as { status?: number } | null)?.status !== 404) {
          console.warn('[cpq_billing_connector] activation guard could not read billing; allowing', err)
        }
        return { ok: true }
      }
      // CA2: a dated amendment takes effect on its effective date, not today.
      const effectiveDate = payloadEffectiveDate(payload)
      if (!earliest || !isActivationBlocked(earliest, effectiveDate ?? deps.today())) return { ok: true }
      return blockedResult(earliest, await deps.translate(), effectiveDate)
    },
  }
}

export const guards: MutationGuard[] = [createActivationGuard()]
