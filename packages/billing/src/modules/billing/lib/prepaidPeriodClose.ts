import type { EntityManager } from '@mikro-orm/postgresql'
import {
  BillingAccount,
  BillingAccountBalance,
  BillingAccountTransaction,
  BillingInvoice,
  BillingInvoiceLine,
  BillingItem,
  BillingStatement,
  BillingRun,
} from '../data/entities'
import {
  addDays,
  advanceNextBillDate,
  clampPeriodToBillingStart,
  deriveBillPeriod,
  isCycleDue,
  shiftCycles,
  type BillPeriod,
} from './billPeriod'
import { accountCycleSpec } from './accountCycle'
import { applyBalanceMovement } from './balanceLedger'
import { resolveLowBalanceThreshold } from './balanceStatus'
import {
  buildInvoiceLinesFromItems,
  buildRecurringLineDescriptors,
  displayPeriod,
  writeDraftInvoice,
  type InvoiceLineDescriptor,
} from './invoiceWriter'
import { shouldIncludeItem, type SelectableItem } from './itemSelector'
import {
  computeRecurringLines,
  type AccountWindowState,
  type RecurringItemState,
  type RecurringSkip,
  type StatusAppliedUpdate,
} from './servicePeriods'
import { loadRecurringSchedules, type RecurringSchedules } from './itemSchedules'
import { loadDocumentLabelTranslator } from './documentTranslator'
import { absMoney, addMoney, fromUnits, subMoney, toUnits } from './money'
import {
  getLowBalanceThresholdDefault,
  getNearLimitBufferDefault,
  getPrepaidCloseDocument,
  getPrepaidFundingMode,
  getPrepaidTaxPoint,
  getStatementEnabled,
} from './prepaidConfig'
import {
  buildVatSummary,
  resolvePrepaidDebit,
  type PrepaidDebit,
  type PrepaidTaxPoint,
  type VatSummaryRow,
} from './prepaidTaxPoint'
import { buildBalanceCrossingEvents, type DomainEvent } from './balanceEvents'
import { toIsoDate, toUtcMidnight } from './dateOnly'
import { createTaxCategoryLabeler } from './taxCategoryLabels'
import { lockAccountInTransaction } from './accountLock'
import { findOpenReservation, lockBalanceRow, settleReservation } from './reservationStore'
import { decideActivation, decideRenewalAtClose, findFunding } from './fundingState'
import { getBillingSettings } from './billingSettings'
import { loadAccountWindows } from './accountWindows'

/**
 * Prepaid period close (SPEC-002 P3, reworked by Spec F).
 *
 * A prepaid account never gets a payable draft invoice. For every due bill
 * date D (catch-up up to `asOfDate`, one rule for every trigger) the run:
 *   1. charges `recurring` items per their `charge_timing` and `prorate`
 *      (Spec F, F-D4 — the same `computeRecurringLines` the postpaid engine
 *      uses: in advance → `[D, D + cycle − 1]`, in arrears → `[D − cycle,
 *      D − 1]`) and `one_time` items on the first bill date whose window
 *      overlaps them, debiting the balance through the org's tax point
 *      (Spec F, F-D3 — `resolvePrepaidDebit`);
 *   2. builds a non-fiscal **BillingStatement** for `[D − cycle, D − 1]`
 *      (opening, top-ups, usage, charges taken at D, closing, per-line
 *      breakdown, VAT summary).
 *
 * First cycle (#138): the period never starts before the account's billing
 * start (earliest item `bill_start_date`) — it is clamped to it. When the
 * whole period lies before the start (the first bill date IS the start date)
 * there is no period to close: the cycle takes its in-advance charges and
 * writes NO statement; the first statement then covers `[D, D' − 1]` and
 * opens with the balance after those charges.
 *
 * Metered usage was rated + debited in real time during the period — it is
 * NOT re-rated here; the statement only summarises it.
 *
 * Bill date and item watermarks advance in memory, so test and dry runs
 * simulate every due cycle exactly like a real run; only persistence differs.
 *
 * Anti-duplicate guards: the per-item `billed_to_date` watermark, the
 * deterministic charge `source_ref`, and the statement unique
 * `(bill_account_id, period_start, period_end)`. A statement that already
 * exists for a period means that period was closed: the run skips the
 * statement, still applies (idempotent) charges, and advances — it never
 * leaves the account stuck behind an existing statement.
 *
 * Invoice at close (spec 2026-12-10, UC-B1, `prepaidCloseDocument =
 * 'invoice'`, VAT at consumption): instead of per-line debits and a
 * statement, each bill date writes ONE draft invoice from exactly the lines
 * it charges (`settled_from_wallet`) and ONE wallet debit of
 * `min(gross, max(balance, 0))` linked to it (`invoice_id`), so the wallet
 * never goes negative in this mode. The draft is posted after the Bill Run
 * chunk commits (`lib/closeInvoices.ts`, A1): dated at the bill date, the
 * debit allocated to it, any rest left open (`partially_paid`). The account
 * lock and the balance row are held from the first read to the chunk commit
 * (A10). A rerun of a bill date that already has its invoice returns it and
 * debits nothing; one whose charges are not all on it fails the account.
 */

export type PrepaidCloseMode = 'real' | 'test' | 'dry'

export type PrepaidCycleStatus = 'charged' | 'invoiced' | 'previewed' | 'empty' | 'skipped_existing'

/** Same shape as the postpaid `CycleRecord` (Spec F, P-D6) plus prepaid fields. */
export type PrepaidCycleRecord = {
  bill_date: string
  /** Null for an opening cycle (period entirely before the billing start — no statement). */
  period_start: string | null
  period_end: string | null
  status: PrepaidCycleStatus
  line_count: number
  total_net: string
  /** What left the balance for this bill date (gross in `consumption` mode). */
  total_debit: string
  /** UC-B1: the close invoice of this bill date (`invoice` close document); null otherwise. */
  invoice_id: string | null
  statement_id: string | null
}

/** UC-B1: a close invoice draft written in the chunk, posted after the chunk commits. */
export type CloseInvoiceDraft = { id: string; number: string; billDate: string }

export type PrepaidSkippedItem = {
  item_id: string
  reason: string
  service_period_start: string | null
  service_period_end: string | null
}

export type PrepaidAccountWarnings = {
  skipped_items?: PrepaidSkippedItem[]
  catch_up_cap_reached?: boolean
}

export type PrepaidAccountResult =
  | {
      status: 'success' | 'success_with_warnings' | 'skipped_existing_statement'
      warnings: PrepaidAccountWarnings | null
      statementId: string | null
      cyclesEmitted: number
      cycles: PrepaidCycleRecord[]
      statementEvents: DomainEvent[]
      /** UC-B1: drafts to post after the chunk commits (only in `invoice` close document, real mode). */
      invoiceDrafts?: CloseInvoiceDraft[]
    }
  | { status: 'failed'; errorMessage: string }

const CATCH_UP_HARD_CAP = 60
const SKIPPED_ITEMS_WARNING_CAP = 200
/** Skip reasons that are normal state, not worth surfacing on the outcome. */
const QUIET_SKIP_REASONS = new Set(['item-inactive', 'item-soft-deleted'])

export type ProcessPrepaidParams = {
  asOfDate: Date
  mode: PrepaidCloseMode
  triggeredBy: 'schedule' | 'manual'
}

type ChargeLine = {
  descriptor: InvoiceLineDescriptor
  amounts: PrepaidDebit
  sourceRef: string
}

type CycleContext = {
  mode: PrepaidCloseMode
  taxPoint: PrepaidTaxPoint
  statementEnabled: boolean
  threshold: string
  nearLimitBuffer: string
  creditLimit: string
  /** Spec 2026-12-10 A2: debits clamp the open reservation (`reserve` mode only). */
  clampReservation: boolean
  /** Spec 2026-12-10 UC-B1: one invoice per bill date, settled from the wallet. */
  invoiceMode: boolean
}

function chargeSourceRef(line: InvoiceLineDescriptor, kind: 'charge' | 'credit'): string {
  if (line.billingType === 'one_time') return `one_time-${line.billingItemId}`
  const start = line.servicePeriodStart ? toIsoDate(line.servicePeriodStart) : 'na'
  const end = line.servicePeriodEnd ? toIsoDate(line.servicePeriodEnd) : 'na'
  return `recurring-${line.billingItemId}-${kind}-${start}-${end}`
}

function money4(value: number): string {
  return fromUnits(Math.round(value * 10000))
}

function toSkipWarning(skip: RecurringSkip): PrepaidSkippedItem {
  return {
    item_id: skip.billingItemId,
    reason: skip.reason,
    service_period_start: skip.servicePeriodStart ? toIsoDate(skip.servicePeriodStart) : null,
    service_period_end: skip.servicePeriodEnd ? toIsoDate(skip.servicePeriodEnd) : null,
  }
}

function toCharge(descriptor: InvoiceLineDescriptor, kind: 'charge' | 'credit', taxPoint: PrepaidTaxPoint): ChargeLine {
  return {
    descriptor,
    amounts: resolvePrepaidDebit({
      lineAmount: descriptor.lineAmount,
      priceBasis: descriptor.priceBasis,
      taxRate: descriptor.taxRate,
      taxPoint,
    }),
    sourceRef: chargeSourceRef(descriptor, kind),
  }
}

export async function processPrepaidAccount(
  em: EntityManager,
  account: BillingAccount,
  billRun: BillingRun,
  params: ProcessPrepaidParams,
): Promise<PrepaidAccountResult> {
  const scope = { tenantId: account.tenantId, organizationId: account.organizationId }
  const cycle = accountCycleSpec(account)
  const balanceRow = await em.findOne(BillingAccountBalance, {
    tenantId: account.tenantId,
    billAccountId: account.id,
  })
  // Funded prepaid (spec 2026-12-10, UC-B2): a real close in `reserve` mode
  // takes the account lock (held until the Bill Run chunk commits, A10) and
  // the balance row, notes what the open reservation held, clamps it on every
  // debit and settles it after the first closed cycle. `off`: none of this.
  const fundingMode = await getPrepaidFundingMode(em, scope)
  const reserveMode = params.mode === 'real' && fundingMode === 'reserve'
  // UC-B1: the invoice caps its debit at the balance, so a real close in
  // `invoice` mode holds the account lock and the balance row too.
  const invoiceMode = (await getPrepaidCloseDocument(em, scope)) === 'invoice'
  const reservationScope = { ...scope, billAccountId: account.id }
  let openReservation = null as Awaited<ReturnType<typeof findOpenReservation>>
  let reservedAtClose = '0'
  if (reserveMode || (invoiceMode && params.mode === 'real')) {
    await lockAccountInTransaction(em, { tenantId: account.tenantId, billAccountId: account.id })
    await lockBalanceRow(em, reservationScope)
  }
  // Funding state (spec 2026-12-10, UC-B3): a real close in `reserve` mode is
  // a funding decision point. An account never decided before takes its
  // activation decision first (rule 13), which opens the reservation of the
  // period this close charges; each closed cycle then decides the renewal
  // (rule 12). Events go out with the statement events, after the commit.
  const fundingSettings = reserveMode ? await getBillingSettings(em, scope) : null
  let funding = reserveMode ? await findFunding(em, reservationScope) : null
  const fundingEvents: DomainEvent[] = []
  if (fundingSettings && isCycleDue(toUtcMidnight(account.nextBillDate), params.asOfDate)) {
    const activation = await decideActivation(em, account, fundingSettings, funding, toIsoDate(account.nextBillDate))
    funding = activation.row
    fundingEvents.push(...activation.events)
  }
  if (reserveMode) {
    openReservation = await findOpenReservation(em, reservationScope)
    reservedAtClose = openReservation?.reserved ?? '0'
  }
  const ctx: CycleContext = {
    invoiceMode,
    clampReservation: reserveMode,
    mode: params.mode,
    taxPoint: await getPrepaidTaxPoint(em, scope),
    statementEnabled: await getStatementEnabled(em, scope),
    threshold: resolveLowBalanceThreshold(
      balanceRow?.lowBalanceThreshold ?? null,
      await getLowBalanceThresholdDefault(em, scope),
    ),
    nearLimitBuffer: await getNearLimitBufferDefault(em, scope),
    creditLimit: account.creditLimit ?? '0',
  }

  const items = (await em.find(BillingItem, {
    tenantId: account.tenantId,
    organizationId: account.organizationId,
    billAccountId: account.id,
    deletedAt: null,
  } as never)) as BillingItem[]
  const recurringItems = items.filter((it) => it.type === 'recurring')
  const oneTimeItems = items.filter((it) => it.type === 'one_time')
  const billingStart = earliestBillStart(items)
  // Spec 2026-12-10 UC-B4: the unfunded windows of a reactivated account
  // (`reserve` mode only, every close mode): waived days are not charged,
  // charged ones get their own labeled line.
  const accountWindows = fundingMode === 'reserve' ? await loadAccountWindows(em, account) : []
  // Own period, phases and status periods of the recurring items (same engine as postpaid).
  const schedules = await loadRecurringSchedules(em, account, recurringItems, undefined, accountWindows)
  // Unnamed phases print "Free period" / "Phase N", and a charged unfunded
  // window "Unfunded days, charged", in the invoice language.
  const documentTranslate =
    recurringItems.some((it) => it.phasesEnabled) || accountWindows.some((w) => w.charge)
      ? await loadDocumentLabelTranslator(account.invoiceLanguage)
      : undefined
  // UC-B11: VAT category labels in the invoice language (settings read once, only when needed).
  const taxCategoryLabeler = createTaxCategoryLabeler(em, scope, account.invoiceLanguage)

  // In-memory cycle state — persisted per cycle only in real mode.
  const watermarks = new Map<string, Date | null>(
    recurringItems.map((it) => [it.id, it.billedToDate ? toUtcMidnight(it.billedToDate) : null]),
  )
  const billedOneTimes = new Set<string>(oneTimeItems.filter((it) => it.billedToDate).map((it) => it.id))
  let billDate = toUtcMidnight(account.nextBillDate)
  // End of the last closed period — starts the next one (alignment periods).
  let lastBilled: Date | null = account.lastBillDate ? toUtcMidnight(account.lastBillDate) : null
  // Chain opening → closing across cycles. Null on the first cycle →
  // resolved from the prior statement / ledger.
  let previousClosing: string | null = null

  const cycles: PrepaidCycleRecord[] = []
  const skippedItems: PrepaidSkippedItem[] = []
  const warnings: PrepaidAccountWarnings = {}
  const statementEvents: DomainEvent[] = []
  const invoiceDrafts: CloseInvoiceDraft[] = []
  let lastStatementId: string | null = null

  const pushSkips = (skips: readonly RecurringSkip[]) => {
    for (const skip of skips) {
      if (QUIET_SKIP_REASONS.has(skip.reason)) continue
      if (skippedItems.length < SKIPPED_ITEMS_WARNING_CAP) skippedItems.push(toSkipWarning(skip))
    }
  }

  while (isCycleDue(billDate, params.asOfDate)) {
    if (cycles.length >= CATCH_UP_HARD_CAP) {
      warnings.catch_up_cap_reached = true
      break
    }
    const nextBillDate = advanceNextBillDate(billDate, cycle)
    const derived = deriveBillPeriod(billDate, cycle, lastBilled)
    // First cycle only: never close a period from before the account existed.
    // Null → opening cycle (charges at D, no statement).
    const period = lastBilled ? derived : clampPeriodToBillingStart(derived, billingStart)
    // What this cycle closed through — the next period starts the day after.
    const closedThrough = period ? period.periodEnd : addDays(billDate, -1)

    const { charges, watermarkUpdates, statusUpdates, oneTimesThisCycle, skipped } = collectCycleCharges({
      billDate,
      nextBillDate,
      cycle,
      recurringItems,
      oneTimeItems,
      schedules,
      watermarks,
      billedOneTimes,
      taxPoint: ctx.taxPoint,
      translate: documentTranslate,
    })
    pushSkips(skipped)
    await taxCategoryLabeler.fill(charges.map((charge) => charge.descriptor))

    const closed: ClosePeriodResult = ctx.invoiceMode
      ? await closePrepaidPeriodWithInvoice(em, account, billRun, { billDate, nextBillDate, period, charges, previousClosing }, ctx)
      : await closePrepaidPeriod(em, account, billRun, { billDate, period, charges, previousClosing }, ctx)
    if (closed.draft) invoiceDrafts.push(closed.draft)
    previousClosing = closed.closingBalance
    statementEvents.push(...closed.events)
    if (closed.statementId) lastStatementId = closed.statementId
    cycles.push(closed.record)
    if (openReservation) {
      // Phase 3: the first closed cycle settles the open reservation and
      // releases the rest. The next one opens on the next credit or increase.
      await settleReservation(em, openReservation, {
        billDate,
        charged: closed.record.total_debit,
        reservedAtClose,
        // UC-B1: the debit that settles the reservation is allocated to this invoice.
        invoiceId: closed.record.invoice_id,
      })
      openReservation = null
    }

    // Advance the in-memory state (every mode); persist in real mode only.
    for (const [itemId, watermark] of watermarkUpdates) watermarks.set(itemId, watermark)
    schedules.remember(statusUpdates)
    for (const item of oneTimesThisCycle) billedOneTimes.add(item.id)
    if (params.mode === 'real') {
      const now = new Date()
      for (const item of recurringItems) {
        if (!watermarkUpdates.has(item.id)) continue
        item.billedToDate = watermarkUpdates.get(item.id) ?? null
        item.updatedAt = now
      }
      schedules.persist(statusUpdates, now)
      for (const item of oneTimesThisCycle) {
        item.billedToDate = closedThrough
        item.updatedAt = now
      }
      account.nextBillDate = nextBillDate
      account.lastBillDate = closedThrough
      account.updatedAt = now
      await em.flush()
      if (fundingSettings) {
        // Rule 12: reserve the next period (A4: never for a lapsed account).
        // The reservation it opens is the one the next cycle of a catch-up settles.
        const renewal = await decideRenewalAtClose(em, account, fundingSettings, funding, billDate)
        funding = renewal.row
        fundingEvents.push(...renewal.events)
        openReservation = await findOpenReservation(em, reservationScope)
        reservedAtClose = openReservation?.reserved ?? '0'
      }
    }
    billDate = nextBillDate
    lastBilled = closedThrough
  }

  statementEvents.push(...fundingEvents)
  const finalWarnings: PrepaidAccountWarnings = {
    ...warnings,
    ...(skippedItems.length ? { skipped_items: skippedItems } : {}),
  }
  return {
    status: warnings.catch_up_cap_reached ? 'success_with_warnings' : 'success',
    warnings: Object.keys(finalWarnings).length ? finalWarnings : null,
    statementId: lastStatementId,
    cyclesEmitted: cycles.filter((c) => c.status === 'charged' || c.status === 'previewed').length,
    cycles,
    statementEvents,
    ...(invoiceDrafts.length ? { invoiceDrafts } : {}),
  }
}

/** Earliest `bill_start_date` over the account's items — its billing start (null without items). */
function earliestBillStart(items: readonly BillingItem[]): Date | null {
  let earliest: Date | null = null
  for (const item of items) {
    if (!item.billStartDate) continue
    const start = toUtcMidnight(item.billStartDate)
    if (!earliest || start.getTime() < earliest.getTime()) earliest = start
  }
  return earliest
}

type CycleChargesInput = {
  billDate: Date
  nextBillDate: Date
  cycle: ReturnType<typeof accountCycleSpec>
  recurringItems: readonly BillingItem[]
  oneTimeItems: readonly BillingItem[]
  schedules: RecurringSchedules
  watermarks: ReadonlyMap<string, Date | null>
  billedOneTimes: ReadonlySet<string>
  taxPoint: PrepaidTaxPoint
  translate?: Awaited<ReturnType<typeof loadDocumentLabelTranslator>>
}

type CycleCharges = {
  charges: ChargeLine[]
  watermarkUpdates: Map<string, Date | null>
  statusUpdates: StatusAppliedUpdate[]
  oneTimesThisCycle: BillingItem[]
  skipped: RecurringSkip[]
}

/**
 * The charges one bill date takes, against the in-memory watermarks: used
 * by the close and by the reservation requirement forecast (spec
 * 2026-12-10, UC-B2), so both always agree on what a close debits.
 */
function collectCycleCharges(input: CycleChargesInput): CycleCharges {
  const { billDate, nextBillDate, cycle, schedules, watermarks, taxPoint } = input
  // ── Recurring: service periods against the in-memory watermarks ──
  const charges: ChargeLine[] = []
  const watermarkUpdates = new Map<string, Date | null>()
  const statusUpdates: StatusAppliedUpdate[] = []
  const skipped: RecurringSkip[] = []
  for (const item of input.recurringItems) {
    const unitPrice = (item.rateJson as { unit_price?: number } | null)?.unit_price
    if (typeof unitPrice !== 'number') continue
    const computed = computeRecurringLines(
      schedules.toState(item, watermarks.get(item.id) ?? null, unitPrice),
      { billDate, cycle },
    )
    if (computed.statusApplied.length > 0) statusUpdates.push(...computed.statusApplied)
    skipped.push(...computed.skipped)
    if (computed.newBilledToDate?.getTime() !== watermarks.get(item.id)?.getTime()) {
      watermarkUpdates.set(item.id, computed.newBilledToDate)
    }
    const descriptors = buildRecurringLineDescriptors(item, computed.lines, { translate: input.translate })
    descriptors.forEach((descriptor, index) => {
      charges.push(toCharge(descriptor, computed.lines[index]?.kind ?? 'charge', taxPoint))
    })
  }

  // ── One-time: first bill date whose [D − cycle, D + cycle − 1] window
  //    overlaps (same rule as postpaid) ──
  const oneTimeWindow: BillPeriod = {
    periodStart: shiftCycles(billDate, cycle, -1),
    periodEnd: addDays(nextBillDate, -1),
  }
  const oneTimesThisCycle = input.oneTimeItems.filter(
    (it) => !input.billedOneTimes.has(it.id) && shouldIncludeItem(it as SelectableItem, oneTimeWindow).include,
  )
  for (const descriptor of buildInvoiceLinesFromItems(oneTimesThisCycle)) {
    charges.push(toCharge(descriptor, 'charge', taxPoint))
  }
  return { charges, watermarkUpdates, statusUpdates, oneTimesThisCycle, skipped }
}

export type PrepaidRequirementForecast = {
  /** Bill date of the next close (the account's `nextBillDate`). */
  billDate: string
  /** Service period that close closes (YYYY-MM-DD). */
  periodStart: string
  periodEnd: string
  /** What that close would debit (gross in `consumption` mode), never below 0. */
  requirement: string
}

export type ForecastOptions = {
  /** Items to forecast with (default: the account's items). Preview passes edited copies. */
  items?: readonly BillingItem[]
  /** Ids of `items` that are not stored yet: their schedules are not loaded. */
  transientItemIds?: ReadonlySet<string>
  taxPoint?: PrepaidTaxPoint
  /**
   * Spec 2026-12-10 UC-B4: the account windows to forecast with (a
   * reactivation passes the stored ones plus the window it would write).
   * Default: the stored ones in `reserve` mode, none in `off` mode.
   */
  accountWindows?: readonly AccountWindowState[]
  /**
   * Spec 2026-12-10 UC-B4 (YYYY-MM-DD): forecast as if every no-charge
   * status period still open on this day ended the day before (the consumer
   * resumes the lines on `funding_reactivated`), so a reactivation quotes a
   * full period, not the suspended one.
   */
  resumeStatusesOn?: string
}

/**
 * `resumeStatusesOn`: status periods still open on `onIso` end the day
 * before (one that starts that very day is dropped); earlier and later
 * ones are kept as they are.
 */
function resumeStatuses(state: RecurringItemState, onIso: string): RecurringItemState {
  if (!state.statusPeriods || state.statusPeriods.length === 0) return state
  const dayBefore = addDays(toUtcMidnight(onIso), -1)
  const statusPeriods: NonNullable<RecurringItemState['statusPeriods']>[number][] = []
  for (const period of state.statusPeriods) {
    const from = toIsoDate(period.fromDate)
    const to = period.toDate ? toIsoDate(period.toDate) : null
    if (period.deletedAt || from > onIso || (to !== null && to < onIso)) statusPeriods.push(period)
    else if (from < onIso) statusPeriods.push({ ...period, toDate: dayBefore })
  }
  return { ...state, statusPeriods }
}

/**
 * Requirement of the open period (spec 2026-12-10, rule 1): exactly what the
 * next close (at `nextBillDate`) would debit, computed with the close's own
 * engine and nothing written. Recurring lines per their charge timing and
 * proration, one-time items still to be charged, VAT in `consumption` mode.
 * Usage is not forecast (it is debited in real time).
 */
export async function forecastPrepaidRequirement(
  em: EntityManager,
  account: BillingAccount,
  options: ForecastOptions = {},
): Promise<PrepaidRequirementForecast> {
  const scope = { tenantId: account.tenantId, organizationId: account.organizationId }
  const cycle = accountCycleSpec(account)
  const items =
    options.items ??
    ((await em.find(BillingItem, {
      tenantId: account.tenantId,
      organizationId: account.organizationId,
      billAccountId: account.id,
      deletedAt: null,
    } as never)) as BillingItem[])
  const recurringItems = items.filter((it) => it.type === 'recurring')
  const oneTimeItems = items.filter((it) => it.type === 'one_time')
  const transient = options.transientItemIds ?? new Set<string>()
  const accountWindows =
    options.accountWindows ??
    ((await getPrepaidFundingMode(em, scope)) === 'reserve' ? await loadAccountWindows(em, account) : [])
  const loaded = await loadRecurringSchedules(
    em,
    account,
    recurringItems.filter((it) => !transient.has(it.id)),
    undefined,
    accountWindows,
  )
  const resumeOn = options.resumeStatusesOn
  const schedules: RecurringSchedules = resumeOn
    ? { ...loaded, toState: (item, billedToDate, unitPrice) => resumeStatuses(loaded.toState(item, billedToDate, unitPrice), resumeOn) }
    : loaded
  const taxPoint = options.taxPoint ?? (await getPrepaidTaxPoint(em, scope))

  const billDate = toUtcMidnight(account.nextBillDate)
  const nextBillDate = advanceNextBillDate(billDate, cycle)
  const lastBilled = account.lastBillDate ? toUtcMidnight(account.lastBillDate) : null
  const derived = deriveBillPeriod(billDate, cycle, lastBilled)
  const period = lastBilled ? derived : clampPeriodToBillingStart(derived, earliestBillStart(items))
  const { charges } = collectCycleCharges({
    billDate,
    nextBillDate,
    cycle,
    recurringItems,
    oneTimeItems,
    schedules,
    watermarks: new Map(recurringItems.map((it) => [it.id, it.billedToDate ? toUtcMidnight(it.billedToDate) : null])),
    billedOneTimes: new Set(oneTimeItems.filter((it) => it.billedToDate).map((it) => it.id)),
    taxPoint,
  })
  let requirement = 0
  for (const charge of charges) requirement += toUnits(money4(charge.amounts.debit))
  return {
    billDate: toIsoDate(billDate),
    // An opening cycle (no period before the billing start) reserves for
    // the in-advance charges it takes: the cycle starting at the bill date.
    periodStart: toIsoDate(period ? period.periodStart : billDate),
    periodEnd: toIsoDate(period ? period.periodEnd : addDays(nextBillDate, -1)),
    requirement: fromUnits(Math.max(0, requirement)),
  }
}

type ClosePeriodInput = {
  billDate: Date
  /** The bill date after this one (invoice mode: display period fallback of a one-time-only invoice). */
  nextBillDate?: Date
  /** Null for an opening cycle: charges only, no statement. */
  period: BillPeriod | null
  charges: ChargeLine[]
  previousClosing: string | null
}

type ClosePeriodResult = {
  record: PrepaidCycleRecord
  /** The statement CREATED by this close (null when skipped or not written). */
  statementId: string | null
  closingBalance: string
  events: DomainEvent[]
  /** UC-B1: a draft written (or found still draft) by this close, to post after the chunk commits. */
  draft?: CloseInvoiceDraft
}

type DebitBreakdownEntry = {
  billing_item_id: string
  billing_type: string
  description: string
  quantity: string
  /** What left the balance (kept as `amount` for older statement readers). */
  amount: string
  net: string
  tax: string
  tax_rate: string
  service_period_start: string | null
  service_period_end: string | null
  proration: unknown
  /** UC-B11: only on lines with a VAT category. */
  tax_category_code?: string
  tax_category_label?: string
}

async function closePrepaidPeriod(
  em: EntityManager,
  account: BillingAccount,
  billRun: BillingRun,
  input: ClosePeriodInput,
  ctx: CycleContext,
): Promise<ClosePeriodResult> {
  const { period, charges } = input
  const periodStartIso = period ? toIsoDate(period.periodStart) : null
  const periodEndIso = period ? toIsoDate(period.periodEnd) : null

  // Statement anti-duplicate (real only — test / dry never write statements).
  // Matched on the period END, which identifies the bill date: a statement
  // written before the first-cycle rule (#138) for the same bill date with an
  // earlier, pre-start `period_start` still counts as "this period is closed".
  // Date-only parameters go as ISO strings (P-D5).
  const existingStatement =
    ctx.mode === 'real' && periodEndIso
      ? await em.findOne(BillingStatement, {
          tenantId: account.tenantId,
          billAccountId: account.id,
          periodEnd: periodEndIso,
        } as never)
      : null

  // Ledger window of this statement: (previous bill date, this bill date] —
  // i.e. from the day after the previous bill date up to and including the
  // bill date D itself. Charges are taken AT D, so money that arrives on D
  // (a top-up made on the bill date) belongs to the same statement as the
  // charges — never an opening balance that pretends the account was short.
  // Consecutive windows stay contiguous: [D_prev + 1, D + 1).
  //
  // Opening cycle (no period): everything up to and including D folds into
  // the opening, so the chain continues from the balance after D's charges.
  const windowEnd = addDays(input.billDate, 1) // exclusive upper bound
  const windowStart = period ? addDays(period.periodStart, 1) : windowEnd
  const openingBalance = period
    ? await resolveOpeningBalance(em, account, windowStart, input.billDate, period, input.previousClosing)
    : (input.previousClosing ?? (await sumLedgerBefore(em, account, windowStart, input.billDate)))
  let totalTopups = '0.0000'
  let totalUsage = '0.0000'
  let totalAdjustments = '0.0000'
  if (period) {
    totalTopups = await sumByTypeInWindow(em, account, 'topup', windowStart, windowEnd)
    totalUsage = absMoney(await sumByTypeInWindow(em, account, 'usage', windowStart, windowEnd))
    // Manual adjustments / reversals in the window — SIGNED. A first-class term
    // so the statement stays self-consistent and the chain never drifts.
    totalAdjustments = addMoney(
      await sumByTypeInWindow(em, account, 'adjustment', windowStart, windowEnd),
      await sumByTypeInWindow(em, account, 'reversal', windowStart, windowEnd),
    )
  }

  let totalRecurring = '0.0000'
  let totalNet = '0.0000'
  const breakdown: DebitBreakdownEntry[] = []
  const chargeTransactionIds: string[] = []
  let balanceBefore: string | null = null
  let balanceAfter: string | null = null

  for (const charge of charges) {
    const { descriptor, amounts } = charge
    const debit = money4(amounts.debit)
    // UC-B11: additive keys, only when the item has a VAT category.
    const category = descriptor.taxCategoryCode
      ? { tax_category_code: descriptor.taxCategoryCode, tax_category_label: descriptor.taxCategoryLabel ?? descriptor.taxCategoryCode }
      : {}
    totalRecurring = addMoney(totalRecurring, debit)
    totalNet = addMoney(totalNet, money4(amounts.net))
    const metadata = {
      bill_date: toIsoDate(input.billDate),
      bill_period_start: periodStartIso,
      bill_period_end: periodEndIso,
      bill_run_id: billRun.id,
      service_period_start: descriptor.servicePeriodStart ? toIsoDate(descriptor.servicePeriodStart) : null,
      service_period_end: descriptor.servicePeriodEnd ? toIsoDate(descriptor.servicePeriodEnd) : null,
      net: money4(amounts.net),
      tax: money4(amounts.tax),
      tax_rate: String(amounts.taxRate),
      tax_point: ctx.taxPoint,
      ...category,
      ...(descriptor.metadataExtra ?? {}),
    }
    breakdown.push({
      billing_item_id: descriptor.billingItemId,
      billing_type: descriptor.billingType,
      description: descriptor.description,
      quantity: descriptor.quantity,
      amount: debit,
      net: metadata.net,
      tax: metadata.tax,
      tax_rate: metadata.tax_rate,
      service_period_start: metadata.service_period_start,
      service_period_end: metadata.service_period_end,
      proration: (descriptor.metadataExtra as { proration?: unknown } | undefined)?.proration ?? null,
      ...category,
    })
    if (ctx.mode !== 'real') continue
    const movement = await applyBalanceMovement(em, {
      organizationId: account.organizationId,
      tenantId: account.tenantId,
      billAccountId: account.id,
      currencyCode: account.currencyCode,
      // Credits back (an item ended inside a charged period) stay typed as the
      // charge they reverse: adjustments are summed by date window on
      // statements and would be counted twice.
      type: descriptor.billingType === 'one_time' ? 'one_time' : 'recurring',
      amount: fromUnits(-toUnits(debit)),
      description: descriptor.description,
      billingItemId: descriptor.billingItemId,
      sourceRef: charge.sourceRef,
      metadata,
      clampReservation: ctx.clampReservation,
    })
    if (balanceBefore === null) balanceBefore = movement.balanceBefore
    balanceAfter = movement.balanceAfter
    if (!movement.deduplicated) chargeTransactionIds.push(movement.transaction.id)
  }
  if (ctx.mode === 'real' && charges.length > 0) await em.flush()

  // closing = opening + top-ups + adjustments − usage − charges.
  const closingBalance = subMoney(
    subMoney(addMoney(addMoney(openingBalance, totalTopups), totalAdjustments), totalUsage),
    totalRecurring,
  )
  const vatSummary: VatSummaryRow[] = buildVatSummary(
    charges.map((c) => ({
      ...c.amounts,
      taxCategoryCode: c.descriptor.taxCategoryCode ?? null,
      taxCategoryLabel: c.descriptor.taxCategoryLabel ?? null,
    })),
    ctx.taxPoint,
  )

  const events: DomainEvent[] =
    balanceBefore !== null && balanceAfter !== null
      ? buildBalanceCrossingEvents({
          scope: {
            billAccountId: account.id,
            tenantId: account.tenantId,
            organizationId: account.organizationId,
            currencyCode: account.currencyCode,
          },
          balanceBefore,
          balanceAfter,
          threshold: ctx.threshold,
          creditLimit: ctx.creditLimit,
          nearLimitBuffer: ctx.nearLimitBuffer,
        })
      : []

  let createdStatementId: string | null = null
  if (ctx.mode === 'real' && ctx.statementEnabled && period && !existingStatement) {
    const now = new Date()
    const statement = em.create(BillingStatement, {
      organizationId: account.organizationId,
      tenantId: account.tenantId,
      billAccountId: account.id,
      billRunId: billRun.id,
      periodStart: period.periodStart,
      periodEnd: period.periodEnd,
      currencyCode: account.currencyCode,
      openingBalance,
      totalTopups,
      totalUsage,
      totalRecurring,
      totalAdjustments,
      closingBalance,
      debitBreakdown: { items: breakdown, bill_date: toIsoDate(input.billDate), tax_point: ctx.taxPoint },
      vatSummary,
      status: 'generated',
      createdAt: now,
      updatedAt: now,
    })
    em.persist(statement)
    await em.flush()
    createdStatementId = statement.id
    if (chargeTransactionIds.length > 0) {
      await em.nativeUpdate(
        BillingAccountTransaction,
        { id: { $in: chargeTransactionIds } } as never,
        { statementId: createdStatementId } as never,
      )
    }
    events.push({
      id: 'billing.statement.generated',
      payload: {
        statementId: createdStatementId,
        billAccountId: account.id,
        tenantId: account.tenantId,
        organizationId: account.organizationId,
        billRunId: billRun.id,
        periodStart: periodStartIso,
        periodEnd: periodEndIso,
        currencyCode: account.currencyCode,
        openingBalance,
        closingBalance,
        totalTopups,
        totalUsage,
        totalRecurring,
        totalAdjustments,
      },
    })
  }

  let status: PrepaidCycleStatus
  if (ctx.mode !== 'real') status = charges.length > 0 ? 'previewed' : 'empty'
  else if (existingStatement && chargeTransactionIds.length === 0) status = 'skipped_existing'
  else status = chargeTransactionIds.length > 0 ? 'charged' : 'empty'

  return {
    record: {
      bill_date: toIsoDate(input.billDate),
      period_start: periodStartIso,
      period_end: periodEndIso,
      status,
      line_count: charges.length,
      total_net: totalNet,
      total_debit: totalRecurring,
      invoice_id: null,
      statement_id: createdStatementId ?? existingStatement?.id ?? null,
    },
    statementId: createdStatementId,
    closingBalance,
    events,
  }
}

/** Same key on a charge and on an invoice line: item + covered service period. */
function chargeLineKey(
  billingItemId: string | null | undefined,
  start: Date | string | null | undefined,
  end: Date | string | null | undefined,
): string {
  return `${billingItemId ?? ''}|${start ? toIsoDate(start) : ''}|${end ? toIsoDate(end) : ''}`
}

/** Deterministic `source_ref` of the one wallet debit of a bill date's close invoice. */
export function closeInvoiceDebitRef(billDateIso: string): string {
  return `close-invoice-${billDateIso}`
}

/**
 * Spec 2026-12-10 UC-B1: the close of one bill date in `invoice` mode.
 *
 *   1. One draft invoice (`settled_from_wallet`) from exactly the lines the
 *      close charges: same descriptors, so the same service periods,
 *      proration, phases, VAT rate and VAT category snapshot as a statement
 *      line (UC-B11). Numbered only at post, after the chunk commits (A1).
 *   2. One wallet debit `min(gross, max(balance, 0))` linked to it: the
 *      wallet never goes negative in this mode (rule 7). It clamps the open
 *      reservation like any debit and is what settles it.
 *   3. No statement: the invoice is the document of the period (BD7).
 *
 * A bill date that already has its invoice (a rerun, rule 9) returns it and
 * debits nothing new (the debit `source_ref` is deterministic too). If the
 * rerun charges something the invoice does not carry, the account fails
 * rather than charging it silently twice or never.
 */
async function closePrepaidPeriodWithInvoice(
  em: EntityManager,
  account: BillingAccount,
  billRun: BillingRun,
  input: ClosePeriodInput,
  ctx: CycleContext,
): Promise<ClosePeriodResult> {
  const { period, charges } = input
  const billDateIso = toIsoDate(input.billDate)
  const periodStartIso = period ? toIsoDate(period.periodStart) : null
  const periodEndIso = period ? toIsoDate(period.periodEnd) : null
  let totalNet = '0.0000'
  let totalCharged = '0.0000'
  for (const charge of charges) {
    totalNet = addMoney(totalNet, money4(charge.amounts.net))
    totalCharged = addMoney(totalCharged, money4(charge.amounts.debit))
  }
  const record = (patch: Partial<PrepaidCycleRecord>): PrepaidCycleRecord => ({
    bill_date: billDateIso,
    period_start: periodStartIso,
    period_end: periodEndIso,
    status: 'empty',
    line_count: charges.length,
    total_net: totalNet,
    total_debit: '0.0000',
    invoice_id: null,
    statement_id: null,
    ...patch,
  })
  const closingBalance = input.previousClosing ?? '0.0000'

  if (ctx.mode !== 'real') {
    // Test / dry: what the invoice would charge; nothing written.
    return {
      record: record({ status: charges.length > 0 ? 'previewed' : 'empty', total_debit: totalCharged }),
      statementId: null,
      closingBalance,
      events: [],
    }
  }
  if (charges.length === 0) return { record: record({}), statementId: null, closingBalance, events: [] }

  const scope = { tenantId: account.tenantId, organizationId: account.organizationId }
  const debitRef = closeInvoiceDebitRef(billDateIso)
  const existing = await em.findOne(BillingInvoice, {
    ...scope,
    billAccountId: account.id,
    billDate: billDateIso,
    documentType: 'invoice',
    testRun: false,
    deletedAt: null,
  } as never)
  if (existing) {
    await assertChargesOnInvoice(em, scope, existing, charges)
    const debit = await em.findOne(BillingAccountTransaction, {
      tenantId: account.tenantId,
      billAccountId: account.id,
      sourceRef: debitRef,
      deletedAt: null,
    } as never)
    return {
      record: record({
        status: 'skipped_existing',
        total_debit: debit ? absMoney(debit.amount) : '0.0000',
        invoice_id: existing.id,
      }),
      statementId: null,
      closingBalance,
      events: [],
      // A draft left by a post that never ran (or failed) is posted again.
      ...(existing.status === 'draft' ? { draft: { id: existing.id, number: existing.number, billDate: billDateIso } } : {}),
    }
  }

  const lines = charges.map((charge) => charge.descriptor)
  const fallback: BillPeriod = period ?? {
    periodStart: input.billDate,
    periodEnd: input.nextBillDate ? addDays(input.nextBillDate, -1) : input.billDate,
  }
  const written = await writeDraftInvoice(em, {
    mode: 'real',
    account,
    billDate: input.billDate,
    period: displayPeriod(lines, fallback),
    billRunId: billRun.id,
    lines,
    settledFromWallet: true,
  })
  const invoiceId = written.invoiceId as string
  const invoiceNumber = written.invoiceNumber as string

  // Rule 7: the wallet pays what it holds, never more than the gross.
  const balance = await lockBalanceRow(em, { ...scope, billAccountId: account.id })
  const grossUnits = Math.max(0, toUnits(written.totalGross))
  const debitUnits = Math.min(grossUnits, Math.max(0, toUnits(balance)))
  const events: DomainEvent[] = []
  if (debitUnits > 0) {
    const movement = await applyBalanceMovement(em, {
      organizationId: account.organizationId,
      tenantId: account.tenantId,
      billAccountId: account.id,
      currencyCode: account.currencyCode,
      type: 'invoice',
      amount: fromUnits(-debitUnits),
      description: `Invoice ${billDateIso}`,
      invoiceId,
      sourceRef: debitRef,
      metadata: {
        bill_date: billDateIso,
        bill_period_start: periodStartIso,
        bill_period_end: periodEndIso,
        bill_run_id: billRun.id,
        invoice_id: invoiceId,
        invoice_gross: fromUnits(grossUnits),
        invoice_net: written.totalNet,
        open_after_debit: fromUnits(grossUnits - debitUnits),
        line_count: lines.length,
        tax_point: ctx.taxPoint,
      },
      clampReservation: ctx.clampReservation,
    })
    events.push(
      ...buildBalanceCrossingEvents({
        scope: {
          billAccountId: account.id,
          tenantId: account.tenantId,
          organizationId: account.organizationId,
          currencyCode: account.currencyCode,
        },
        balanceBefore: movement.balanceBefore,
        balanceAfter: movement.balanceAfter,
        threshold: ctx.threshold,
        creditLimit: ctx.creditLimit,
        nearLimitBuffer: ctx.nearLimitBuffer,
      }),
    )
  }
  return {
    record: record({ status: 'invoiced', total_debit: fromUnits(debitUnits), invoice_id: invoiceId }),
    statementId: null,
    closingBalance,
    events,
    draft: { id: invoiceId, number: invoiceNumber, billDate: billDateIso },
  }
}

/** Rule 9 guard: every charge of a rerun must already be a line of the bill date's invoice. */
async function assertChargesOnInvoice(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  invoice: BillingInvoice,
  charges: readonly ChargeLine[],
): Promise<void> {
  const lines = (await em.find(BillingInvoiceLine, { ...scope, invoiceId: invoice.id, deletedAt: null } as never)) as BillingInvoiceLine[]
  const onInvoice = new Map<string, number>()
  for (const line of lines) {
    const key = chargeLineKey(line.billingItemId, line.servicePeriodStart, line.servicePeriodEnd)
    onInvoice.set(key, (onInvoice.get(key) ?? 0) + 1)
  }
  for (const charge of charges) {
    const key = chargeLineKey(
      charge.descriptor.billingItemId,
      charge.descriptor.servicePeriodStart,
      charge.descriptor.servicePeriodEnd,
    )
    const left = onInvoice.get(key) ?? 0
    if (left <= 0) {
      throw new Error(
        `Bill date ${toIsoDate(invoice.billDate ?? new Date())} already has invoice ${invoice.number}, which does not carry every charge of this close`,
      )
    }
    onInvoice.set(key, left - 1)
  }
}

/**
 * Resolve a period's opening balance by chaining from the prior statement's
 * closing (the spec's "chains cleanly"), with a ledger fallback for the very
 * first statement. Charges are stamped at run time (after the window), so a
 * `SUM(amount WHERE created_at < period_start)` would drop the prior
 * period's charges and break the chain. Resolution order:
 *   1. previous cycle's closing (catch-up, in this run),
 *   2. the prior persisted statement's closing (month-over-month),
 *   3. the ledger balance before the first-ever statement window
 *      (`sumLedgerBefore` — charges of earlier, statement-less cycles count).
 */
async function resolveOpeningBalance(
  em: EntityManager,
  account: BillingAccount,
  windowStart: Date,
  billDate: Date,
  period: BillPeriod,
  previousClosing: string | null,
): Promise<string> {
  if (previousClosing !== null) return previousClosing
  const prior = await em.findOne(
    BillingStatement,
    {
      tenantId: account.tenantId,
      organizationId: account.organizationId,
      billAccountId: account.id,
      periodEnd: { $lt: toIsoDate(period.periodStart) },
    } as never,
    { orderBy: { periodEnd: 'DESC' } },
  )
  if (prior) return fromUnits(toUnits(prior.closingBalance))
  // First-ever statement: the ledger balance just before its window.
  return sumLedgerBefore(em, account, windowStart, billDate)
}

/**
 * Ledger balance before a statement window, for the first-ever statement.
 * Real-time movements (top-ups, usage, adjustments) count by `created_at <
 * before`. Period-close charges count by the bill date they were taken at
 * (`metadata.bill_date < billDate`), not by `created_at`: a charge is stamped
 * when the run executes, which for a catch-up / future-dated run is unrelated
 * to its bill date. That keeps the charges of an earlier statement-less cycle
 * (an opening cycle, #138) in the opening, and this bill date's own charges
 * (already present on a re-run) out of it. Charges without a `bill_date`
 * (older rows) fall back to `created_at`.
 */
async function sumLedgerBefore(
  em: EntityManager,
  account: BillingAccount,
  before: Date,
  billDate: Date,
): Promise<string> {
  const rows = (await em.execute(
    `SELECT COALESCE(SUM(amount), 0) AS total
       FROM billing_account_transactions
      WHERE tenant_id = ? AND organization_id = ? AND bill_account_id = ?
        AND deleted_at IS NULL
        AND CASE
              WHEN type IN ('recurring', 'one_time') AND metadata->>'bill_date' IS NOT NULL
                THEN metadata->>'bill_date' < ?
              ELSE created_at < ?
            END`,
    [account.tenantId, account.organizationId, account.id, toIsoDate(billDate), before],
  )) as unknown as Array<{ total: string }>
  return fromUnits(toUnits(rows?.[0]?.total ?? 0))
}

/** SUM(amount) for one transaction type within [from, to). */
async function sumByTypeInWindow(
  em: EntityManager,
  account: BillingAccount,
  type: string,
  from: Date,
  to: Date,
): Promise<string> {
  const rows = (await em.execute(
    `SELECT COALESCE(SUM(amount), 0) AS total
       FROM billing_account_transactions
      WHERE tenant_id = ? AND organization_id = ? AND bill_account_id = ?
        AND deleted_at IS NULL AND type = ?
        AND created_at >= ? AND created_at < ?`,
    [account.tenantId, account.organizationId, account.id, type, from, to],
  )) as unknown as Array<{ total: string }>
  return fromUnits(toUnits(rows?.[0]?.total ?? 0))
}
