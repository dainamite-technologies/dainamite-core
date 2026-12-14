import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { billingSettingsUpdateSchema, type BillingSettingsUpdateInput } from '../data/validators'
import { getBillingSettings, serializeBillingSettings, taxRateColumn } from '../lib/billingSettings'
import { BillingItem, type BillingSettings } from '../data/entities'
import { normalizeTaxCategories, TAX_CATEGORY_IN_USE } from '../lib/taxCategories'
import { isSchedulerAvailable, registerTenantSchedules, syncBillRunSchedule, type SchedulerContainer } from '../lib/billingSchedules'
import { releaseOpenReservations } from '../lib/reservationStore'

/**
 * `billing.settings.update` — edits the organization's billing settings
 * (Spec 0: prepaid defaults + document number masks; Spec B: seller,
 * payment and document fields). The row always exists (lazily created), so this is a partial
 * update of one row per organization. Masks are validated by the schema.
 *
 * xd-249 scheduled Bill Run: when `scheduledRunEnabled` / `scheduledRunTime`
 * change, the organization's scheduler entry is re-registered BEFORE the row
 * is saved. Turning the schedule on is refused (422) when the scheduler
 * module is missing or rejects the entry, so the setting never says "on"
 * while nothing would fire. Turning it off never fails on the scheduler: the
 * worker re-checks the setting at run time. A schedule change also creates
 * the tenant's reaper / reconciliation rows when missing (best effort).
 */

/** 422 code (and i18n key) when `prepaidCloseDocument = invoice` meets VAT at top-up. */
export const CLOSE_DOCUMENT_NEEDS_CONSUMPTION = 'billing.settings.error.close_document_needs_consumption'

function getEm(ctx: CommandRuntimeContext): EntityManager {
  return (ctx.container.resolve('em') as EntityManager).fork()
}

function money4(value: number): string {
  return (Math.round(value * 10000) / 10000).toFixed(4)
}

const updateSettingsCommand: CommandHandler<
  BillingSettingsUpdateInput,
  ReturnType<typeof serializeBillingSettings>
> = {
  id: 'billing.settings.update',

  async execute(rawInput, ctx) {
    const parsed = billingSettingsUpdateSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    const em = getEm(ctx)
    const settings = await getBillingSettings(em, {
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
    })
    if (parsed.lowBalanceThresholdDefault !== undefined) {
      settings.lowBalanceThresholdDefault = money4(parsed.lowBalanceThresholdDefault)
    }
    if (parsed.nearLimitBufferDefault !== undefined) {
      settings.nearLimitBufferDefault = money4(parsed.nearLimitBufferDefault)
    }
    if (parsed.statementEnabled !== undefined) settings.statementEnabled = parsed.statementEnabled
    if (parsed.topupTaxRate !== undefined) settings.topupTaxRate = parsed.topupTaxRate.toFixed(4)
    if (parsed.topupProvider !== undefined) settings.topupProvider = parsed.topupProvider
    if (parsed.prepaidTaxPoint !== undefined) settings.prepaidTaxPoint = parsed.prepaidTaxPoint
    if (parsed.numberMasks !== undefined) {
      settings.numberMasks = { ...(settings.numberMasks ?? {}), ...stripUndefined(parsed.numberMasks) }
    }
    // Spec B — seller / payment / document fields. `null` clears a field.
    if (parsed.legalName !== undefined) settings.legalName = parsed.legalName
    if (parsed.sellerAddress !== undefined) settings.sellerAddress = parsed.sellerAddress
    if (parsed.taxId !== undefined) settings.taxId = parsed.taxId
    if (parsed.bankName !== undefined) settings.bankName = parsed.bankName
    if (parsed.iban !== undefined) settings.iban = parsed.iban
    if (parsed.bic !== undefined) settings.bic = parsed.bic
    if (parsed.invoiceFooter !== undefined) settings.invoiceFooter = parsed.invoiceFooter
    if (parsed.logoAttachmentId !== undefined) settings.logoAttachmentId = parsed.logoAttachmentId
    if (parsed.defaultPaymentTermsDays !== undefined) settings.defaultPaymentTermsDays = parsed.defaultPaymentTermsDays
    if (parsed.defaultTaxRate !== undefined) settings.defaultTaxRate = taxRateColumn(parsed.defaultTaxRate)
    if (parsed.allowFutureProcessingDates !== undefined) {
      settings.allowFutureProcessingDates = parsed.allowFutureProcessingDates
    }
    if (parsed.defaultRenewalGraceDays !== undefined) settings.defaultRenewalGraceDays = parsed.defaultRenewalGraceDays
    if (parsed.defaultInstallationGraceDays !== undefined) {
      settings.defaultInstallationGraceDays = parsed.defaultInstallationGraceDays
    }
    if (parsed.unfundedDaysPolicy !== undefined) settings.unfundedDaysPolicy = parsed.unfundedDaysPolicy
    if (parsed.servicePeriodEndDisplay !== undefined) settings.servicePeriodEndDisplay = parsed.servicePeriodEndDisplay
    if (parsed.taxCategories !== undefined) {
      await assertRemovedCategoriesUnused(em, settings, parsed.taxCategories)
      settings.taxCategories = parsed.taxCategories.map((entry) => ({ code: entry.code, labels: { ...entry.labels } }))
    }

    // Spec 2026-12-10 BD1 / UC-B2. Leaving 'reserve' releases the open
    // reservations: 'off' debits do not clamp them, so they would be stale
    // if the organization switched back later.
    const leavingReserve = parsed.prepaidFundingMode === 'off' && settings.prepaidFundingMode === 'reserve'
    if (parsed.prepaidFundingMode !== undefined) settings.prepaidFundingMode = parsed.prepaidFundingMode

    // Spec 2026-12-10 BD7 / UC-B1: the close invoice carries the VAT of every
    // line, so the wallet must hold net-of-VAT money: 'invoice' needs VAT at
    // consumption. Checked on the values after this update, so neither field
    // can be changed into the forbidden pair.
    if (parsed.prepaidCloseDocument !== undefined) settings.prepaidCloseDocument = parsed.prepaidCloseDocument
    if (settings.prepaidCloseDocument === 'invoice' && settings.prepaidTaxPoint !== 'consumption') {
      throw new CrudHttpError(422, {
        error: 'An invoice at close needs VAT charged at billing',
        code: CLOSE_DOCUMENT_NEEDS_CONSUMPTION,
        fieldErrors: { prepaidCloseDocument: CLOSE_DOCUMENT_NEEDS_CONSUMPTION },
      })
    }

    const nextEnabled = parsed.scheduledRunEnabled ?? settings.scheduledRunEnabled === true
    const nextTime = parsed.scheduledRunTime ?? settings.scheduledRunTime
    const scheduleChanged =
      nextEnabled !== (settings.scheduledRunEnabled === true) || nextTime !== settings.scheduledRunTime
    if (scheduleChanged) {
      await syncScheduleOrRefuse(ctx, { tenantId: parsed.tenantId, organizationId: parsed.organizationId }, {
        scheduledRunEnabled: nextEnabled,
        scheduledRunTime: nextTime,
      })
      settings.scheduledRunEnabled = nextEnabled
      settings.scheduledRunTime = nextTime
    }
    settings.updatedAt = new Date()
    // Released before the mode is saved: if the save fails, 'reserve' simply
    // opens fresh reservations on the next credit.
    if (leavingReserve) {
      await releaseOpenReservations(em, { tenantId: parsed.tenantId, organizationId: parsed.organizationId })
    }
    await em.flush()
    if (scheduleChanged) {
      // Lazy, best effort: organizations created in the admin UI never run
      // `seedDefaults`, so the tenant's reaper / reconciliation rows are
      // (re)created here too. Never changes their enabled flag.
      await registerTenantSchedules(ctx.container as unknown as SchedulerContainer, parsed.tenantId)
    }
    return serializeBillingSettings(settings)
  },
}

/**
 * UC-B11: a VAT category still set on a (not deleted) item cannot leave the
 * list, so no item keeps a code the organization no longer defines. Posted
 * lines are unaffected either way: they carry their own snapshot.
 */
async function assertRemovedCategoriesUnused(
  em: EntityManager,
  settings: BillingSettings,
  next: ReadonlyArray<{ code: string }>,
): Promise<void> {
  const kept = new Set(next.map((entry) => entry.code))
  const removed = normalizeTaxCategories(settings.taxCategories)
    .map((entry) => entry.code)
    .filter((code) => !kept.has(code))
  if (removed.length === 0) return
  const inUse = await em.find(
    BillingItem,
    {
      tenantId: settings.tenantId,
      organizationId: settings.organizationId,
      taxCategory: { $in: removed },
      deletedAt: null,
    } as never,
    { fields: ['id', 'taxCategory'] as never, limit: 100 },
  )
  const codes = [...new Set(inUse.map((item) => item.taxCategory).filter((code): code is string => Boolean(code)))]
  if (codes.length === 0) return
  throw new CrudHttpError(409, {
    error: `VAT categories still used by billing items cannot be removed: ${codes.join(', ')}`,
    code: TAX_CATEGORY_IN_USE,
    codes,
    fieldErrors: { taxCategories: TAX_CATEGORY_IN_USE },
  })
}

const SCHEDULER_UNAVAILABLE = 'billing.settings.error.scheduler_unavailable'
const SCHEDULE_REJECTED = 'billing.settings.error.schedule_rejected'

async function syncScheduleOrRefuse(
  ctx: CommandRuntimeContext,
  scope: { tenantId: string; organizationId: string },
  next: { scheduledRunEnabled: boolean; scheduledRunTime: string },
): Promise<void> {
  const container = ctx.container as unknown as SchedulerContainer
  if (next.scheduledRunEnabled && !isSchedulerAvailable(container)) {
    throw new CrudHttpError(422, {
      error: 'Scheduled Bill Runs need the scheduler module, which is not installed',
      code: SCHEDULER_UNAVAILABLE,
      fieldErrors: { scheduledRunEnabled: SCHEDULER_UNAVAILABLE },
    })
  }
  try {
    await syncBillRunSchedule(container, scope, next)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    if (!next.scheduledRunEnabled) {
      console.warn('[billing] could not update the scheduled Bill Run entry', reason)
      return
    }
    throw new CrudHttpError(422, {
      error: `The scheduler refused the scheduled Bill Run: ${reason}`,
      code: SCHEDULE_REJECTED,
      fieldErrors: { scheduledRunEnabled: SCHEDULE_REJECTED },
    })
  }
}

function stripUndefined(masks: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(masks)) if (value !== undefined) out[key] = value
  return out
}

registerCommand(updateSettingsCommand)

export { updateSettingsCommand }
