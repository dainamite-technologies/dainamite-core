/**
 * CPQ negotiated prices: one-price deals and ramp deals (price phases).
 *
 * Read: `cpq.list_price_adjustments`: every target of a quote, by name (line,
 * applies-to, charge), with its phases (month ranges, names, resulting prices
 * with currency), reason label and author. Ids stay next to the names.
 *
 * Write (`isMutation: true`): `cpq.set_line_price`: one price, or price
 * phases plus a Then price, on one target of a quote line. Product owner
 * decision (PR #153 review): ramp deals must work through MCP and the AI
 * chat. It wraps the Price dialog's atomic API: `POST
 * …/price-adjustments/target/preview` first (no card when the preview reports
 * a conflict or a pricing error), then `PUT …/price-adjustments/target` after
 * the operator confirms the card. One write at a time; the agent re-reads the
 * quote after a confirmed card. The per-row POST / PATCH / DELETE routes stay
 * out of the tools: the target API covers create, change and remove.
 *
 * Texts a person reads (card, results, refusals) are in the operator's
 * language (`toolText()`), like the inventory tools.
 */
import { z } from 'zod'
import { createAiApiOperationRunner, type AiApiOperationResponse, type AiToolExecutionContext } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner'
import type { McpToolContext } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'
import { adjustmentErrorCode, adjustmentErrorText } from '../lib/priceAdjustmentView'
import type { StoredRow } from '../lib/priceDialogView'
import { stateText, targetState } from '../lib/priceDialogView'
import { MAX_TARGET_STEPS, type PriceTarget, type TargetPhase, type TargetThen } from '../lib/targetPrice'
import { aboveStandardCharges, bodyPriceLines, describeTargets, monthsText, rowsOnTarget, targetLabels, type SummaryLine, type SummaryReason, type TargetView } from '../lib/priceTargetSummary'
import { moneyText, reasonText, type Translate } from '../lib/viewText'
import { toolTranslate } from './_i18n'
import {
  CPQ_AI_MAX_PAGE_SIZE,
  defineCpqApiTool,
  quoteRecordVersion,
  runAsTool,
  seg,
  type CpqAiToolDefinition,
  type CpqQuoteLineSnapshot,
  type CpqQuoteSnapshot,
} from './_shared'

const QUOTE_ENTITY = 'cpq:cpq_quote_configuration'
/** Upper bound of list pages read for one quote (10 000 rows). */
const MAX_LIST_PAGES = 100

const quoteIdField = z.string().uuid().describe('CPQ quote id or the linked sales quote id (UUID), as returned by cpq.list_quotes.')

type ListResponse = {
  items?: StoredRow[]
  total?: number
  totalPages?: number
  pricingRevision?: number
  enabled?: boolean
  reasons?: SummaryReason[]
}

type QuoteView = Omit<CpqQuoteSnapshot, 'lines' | 'pricingSummary'> & {
  lines?: Array<CpqQuoteLineSnapshot & SummaryLine> | null
  customerName?: string | null
  pricingSummary?: { dealValue?: { offer?: number | null } | null; nrcTotal?: number | null; mrcTotal?: number | null } | null
}

type Runner = { run: <T>(request: Parameters<ReturnType<typeof createAiApiOperationRunner>['run']>[0]) => Promise<AiApiOperationResponse<T>> }

/** A refused API call in plain words (no raw codes): the agent relays it as is. */
function refusal(t: Translate, response: AiApiOperationResponse<unknown>, fallback: string): Error {
  const details = response.details && typeof response.details === 'object' ? response.details as Record<string, unknown> : {}
  const code = adjustmentErrorCode(response.statusCode, { error: response.error, ...details, details: (details as { details?: unknown }).details })
  const message = code === 'UNKNOWN'
    ? `${fallback}: ${response.error ?? t('cpq.ai.priceTool.requestFailed', 'the request failed')}`
    : adjustmentErrorText(t, code)
  return new Error(typeof details.stepIndex === 'number'
    ? t('cpq.ai.priceTool.inPhase', '{message} (phase {number})', { message, number: details.stepIndex + 1 })
    : message)
}

async function readAllRows(t: Translate, runner: Runner, quoteId: string, first?: ListResponse): Promise<{ rows: StoredRow[]; reasons: SummaryReason[]; pricingRevision: number | null }> {
  const fetchPage = async (page: number): Promise<ListResponse> => {
    const response = await runner.run<ListResponse>({ method: 'GET', path: `/cpq/quotes/${seg(quoteId)}/price-adjustments`, query: { page, pageSize: CPQ_AI_MAX_PAGE_SIZE } })
    if (!response.success || !response.data) throw refusal(t, response, t('cpq.ai.priceTool.readFailed', 'The negotiated prices could not be read'))
    return response.data
  }
  const head = first ?? await fetchPage(1)
  const rows = [...(head.items ?? [])]
  const totalPages = Math.min(head.totalPages ?? 1, MAX_LIST_PAGES)
  for (let page = 2; page <= totalPages; page++) rows.push(...((await fetchPage(page)).items ?? []))
  return { rows, reasons: head.reasons ?? [], pricingRevision: head.pricingRevision ?? null }
}

async function readQuote(t: Translate, runner: Runner, quoteId: string): Promise<QuoteView> {
  const response = await runner.run<QuoteView>({ method: 'GET', path: `/cpq/quotes/${seg(quoteId)}` })
  if (!response.success || !response.data || typeof response.data.id !== 'string') throw refusal(t, response, t('cpq.ai.priceTool.quoteReadFailed', 'The quote could not be read'))
  return response.data
}

const toolRunner = (tool: CpqAiToolDefinition, ctx: McpToolContext): Runner => ({ run: (request) => runAsTool(tool, ctx, request) })

function quoteHeader(quote: QuoteView) {
  return {
    id: quote.id,
    quoteNumber: quote.quoteNumber ?? null,
    customerName: quote.customerName ?? null,
    currencyCode: quote.currencyCode ?? null,
    pricingRevision: quote.pricingRevision ?? null,
  }
}

/* -------------------------------------------------------------------------- */
/*  cpq.list_price_adjustments  ->  GET /api/cpq/quotes/:quoteId/price-adjustments */
/* -------------------------------------------------------------------------- */

export const listPriceAdjustmentsInput = z.object({ quoteId: quoteIdField })
type ListPriceAdjustmentsInput = z.infer<typeof listPriceAdjustmentsInput>

export type ListPriceAdjustmentsOutput = {
  quote: ReturnType<typeof quoteHeader>
  targets: TargetView[]
  total: number
  reasons: Array<{ code: string; label: string; active: boolean }>
}

let listPriceAdjustmentsTool: CpqAiToolDefinition
listPriceAdjustmentsTool = defineCpqApiTool<ListPriceAdjustmentsInput, ListResponse, ListPriceAdjustmentsOutput>({
  name: 'cpq.list_price_adjustments',
  displayName: 'List quote price adjustments',
  description:
    'List the negotiated prices (manual price adjustments, also ramp deals and trials) on a CPQ quote, one item per target. Each target has its line (offering) name, what it applies to ("Whole line · recurring", "Whole line · one-time", "Whole line · all charges", "Charge · <name>"), a one-line summary, and its phases from month 1: month range, the phase name billing gets, the type and value, and the resulting price of the target\'s charges with currency in the first month of the phase (a "Regular price" phase is a gap or the regular price after the last phase). Also the reason (label and note) and the author name. Ids (target, lineId, adjustmentIds) are next to the names; show the names. Change a target with cpq.set_line_price. Returns { quote, targets, total, reasons }.',
  inputSchema: listPriceAdjustmentsInput,
  requiredFeatures: ['cpq.quotes.view'],
  toOperation: (input) => ({
    method: 'GET',
    path: `/cpq/quotes/${seg(input.quoteId)}/price-adjustments`,
    query: { page: 1, pageSize: CPQ_AI_MAX_PAGE_SIZE },
  }),
  mapResponse: async (response, input, ctx: AiToolExecutionContext) => {
    const t = await toolTranslate()
    const runner = createAiApiOperationRunner(ctx) as Runner
    const { rows, reasons } = await readAllRows(t, runner, input.quoteId, response.data ?? {})
    const quote = await readQuote(t, runner, input.quoteId)
    const targets = describeTargets(t, quote, rows, reasons)
    return {
      quote: quoteHeader(quote),
      targets,
      total: targets.length,
      reasons: reasons.map((reason) => ({ code: reason.value, label: reasonText(t, reason.value, reason.label), active: reason.active !== false })),
    }
  },
})

/* -------------------------------------------------------------------------- */
/*  cpq.set_line_price  ->  PUT /api/cpq/quotes/:quoteId/price-adjustments/target */
/* -------------------------------------------------------------------------- */

const PRICED_TYPES = ['price_override', 'discount_percent', 'discount_absolute'] as const

const stepSchema = z.object({
  months: z.number().int().min(1).max(600).describe('Length of the phase in months (a year = 12). Phases run back to back from month 1.'),
  adjustmentType: z.enum(['regular', 'free', ...PRICED_TYPES])
    .describe('regular = keep the regular price in these months (a gap); free = price 0; price_override = set this price; discount_percent = % off the standard price; discount_absolute = amount off.'),
  value: z.number().min(0).optional().describe('Price, percent (above 0, up to 100) or amount. Required except for regular and free.'),
  name: z.string().trim().max(100).optional().describe('Phase name printed on the invoice line, in the customer\'s invoice language (e.g. "Free trial", "Okres próbny"). Ask the user when unsure. Omitted: the phase stays unnamed and billing prints "Free period" / "Phase N" in the invoice language.'),
}).strict()

const thenSchema = z.object({
  adjustmentType: z.enum(PRICED_TYPES).describe('price_override = set price, discount_percent = % off, discount_absolute = amount off.'),
  value: z.number().min(0).describe('Price, percent (above 0, up to 100) or amount.'),
}).strict()

export const setLinePriceInput = z.object({
  quoteId: quoteIdField,
  lineId: z.string().uuid().describe('Quote line id (UUID) from cpq.get_quote lines[].lineId.'),
  appliesTo: z.enum(['recurring', 'one_time', 'all_charges', 'charge'])
    .describe('recurring = the line\'s recurring (MRC) total, the usual target of a ramp deal; one_time = its one-time (NRC) total; all_charges = every charge (% off only); charge = one charge (pass chargeCode). Phases need recurring or a recurring charge.'),
  chargeCode: z.string().trim().min(1).max(255).optional().describe('Charge code from cpq.get_quote lines[].charges[].chargeCode; only with appliesTo charge.'),
  phases: z.array(stepSchema).max(MAX_TARGET_STEPS).optional()
    .describe(`Price phases from month 1, at most ${MAX_TARGET_STEPS} (regular gaps included). Omit (or []) for one price every month. Example ramp: [{months:1,adjustmentType:"free"},{months:3,adjustmentType:"discount_percent",value:50}].`),
  then: thenSchema.nullable().optional()
    .describe('With phases: the price from the month after them to the end; omit or null = back to the regular price. Without phases: the one price, every month. Phases [] and then null remove the negotiated price.'),
  reasonCode: z.string().trim().min(1).max(100).optional()
    .describe('Reason code from cpq.list_price_adjustments reasons[] (active ones), e.g. promotion. Required unless the price is removed.'),
  reasonNote: z.string().trim().max(500).optional().describe('Note; required when reasonCode is other.'),
}).strict().superRefine((input, issue) => {
  const fail = (path: Array<string | number>, message: string) => issue.addIssue({ code: 'custom', path, message })
  if (input.appliesTo === 'charge' && !input.chargeCode) fail(['chargeCode'], 'Pass chargeCode when appliesTo is charge.')
  if (input.appliesTo !== 'charge' && input.chargeCode) fail(['chargeCode'], 'chargeCode goes only with appliesTo charge.')
  const phases = input.phases ?? []
  if (phases.length && (input.appliesTo === 'one_time' || input.appliesTo === 'all_charges')) fail(['phases'], 'Phases price recurring charges only: use appliesTo recurring or charge.')
  if (input.appliesTo === 'all_charges' && input.then && input.then.adjustmentType !== 'discount_percent') fail(['then', 'adjustmentType'], 'All charges takes a % off only.')
  const checkValue = (path: Array<string | number>, type: string, value: number | undefined) => {
    if (type === 'regular' || type === 'free') return
    if (value === undefined) fail([...path, 'value'], 'Enter a value.')
    else if (type === 'discount_percent' && (value <= 0 || value > 100)) fail([...path, 'value'], 'A percent off is above 0 and up to 100.')
    else if (type === 'discount_absolute' && value <= 0) fail([...path, 'value'], 'An amount off is above 0.')
  }
  phases.forEach((phase, index) => checkValue(['phases', index], phase.adjustmentType, phase.value))
  if (input.then) checkValue(['then'], input.then.adjustmentType, input.then.value)
  const writes = phases.some((phase) => phase.adjustmentType !== 'regular') || !!input.then
  if (phases.length && !writes) fail(['phases'], 'Add a phase that is not the regular price, or a then price.')
  if (writes && !input.reasonCode) fail(['reasonCode'], 'Pick a reason (cpq.list_price_adjustments reasons).')
  if (input.reasonCode === 'other' && !input.reasonNote) fail(['reasonNote'], 'Add a note when the reason is other.')
})
type SetLinePriceInput = z.infer<typeof setLinePriceInput>

export function targetOfInput(input: Pick<SetLinePriceInput, 'lineId' | 'appliesTo' | 'chargeCode'>): PriceTarget {
  if (input.appliesTo === 'charge') return { level: 'charge', quoteLineId: input.lineId, chargeCode: input.chargeCode ?? '' }
  return { level: 'line', quoteLineId: input.lineId, chargeTypeFilter: input.appliesTo === 'recurring' ? 'mrc' : input.appliesTo === 'one_time' ? 'nrc' : null }
}

/**
 * The PUT / preview body. A priced phase carries the name the caller typed
 * (in the invoice language); without one it stays unnamed and billing prints
 * its own fallback in the invoice language. The card shows the descriptive
 * label for an unnamed phase.
 */
export function targetBodyOfInput(input: SetLinePriceInput, currencyCode: string | null) {
  let cursor = 1
  const phases: TargetPhase[] = (input.phases ?? []).map((phase) => {
    const fromMonth = cursor
    cursor += phase.months
    if (phase.adjustmentType === 'regular') return { months: phase.months, adjustmentType: 'regular' }
    const adjustmentType = phase.adjustmentType === 'free' ? 'price_override' : phase.adjustmentType
    const value = phase.adjustmentType === 'free' ? 0 : phase.value ?? 0
    const name = phase.name?.trim() || undefined
    return { months: phase.months, adjustmentType, value, ...(name ? { name } : {}) }
  })
  const then: TargetThen | null = input.then ? { adjustmentType: input.then.adjustmentType, value: input.then.value } : null
  const writes = phases.some((phase) => phase.adjustmentType !== 'regular') || !!then
  return {
    target: targetOfInput(input),
    phases,
    then,
    currencyCode,
    ...(writes ? { reasonCode: input.reasonCode ?? null, reasonNote: input.reasonNote ?? null } : {}),
  }
}

type PreviewError = { adjustmentId: string; code: string; conflictsWith?: string; chargeCode?: string; fromMonth?: number; toMonth?: number | null }
type PreviewResponse = { quote?: QuoteView; errors?: PreviewError[] }

/** Preview errors in plain words, by name: "This price overlaps another negotiated price: Internet 300 · Whole line · recurring (2 phases)…". */
export function previewProblems(t: Translate, quote: QuoteView, rows: ReadonlyArray<StoredRow>, errors: ReadonlyArray<PreviewError>): string[] {
  return errors.map((error) => {
    if (error.code === 'ADJUSTMENT_OVERLAP') {
      const other = rows.find((row) => row.id === error.conflictsWith)
      if (!other) return t('cpq.ai.priceTool.overlapUnknown', 'This price overlaps another negotiated price on the quote. Remove that one first, or change it instead.')
      const target = other.level === 'charge'
        ? { level: 'charge' as const, quoteLineId: other.quoteLineId, chargeCode: other.chargeCode ?? '' }
        : { level: 'line' as const, quoteLineId: other.quoteLineId, chargeTypeFilter: other.chargeTypeFilter ?? null }
      const names = targetLabels(t, quote, target)
      const state = stateText(t, targetState(rowsOnTarget(rows, target)))
      const otherName = `${names.lineName} · ${names.appliesTo}${state ? ` (${state})` : ''}`
      return t('cpq.ai.priceTool.overlap', 'This price overlaps another negotiated price: {target}. Remove that one first, or change it instead.', { target: otherName })
    }
    const charge = error.chargeCode ? (quote.lines ?? []).flatMap((line) => line.charges ?? []).find((entry) => entry.chargeCode === error.chargeCode) : undefined
    const where = [charge?.chargeName?.trim(), error.fromMonth !== undefined ? monthsText(t, error.fromMonth, error.toMonth ?? null) : null].filter(Boolean).join(', ')
    const message = adjustmentErrorText(t, error.code)
    return where ? `${where}: ${message}` : message
  })
}

type PreparedPrice = {
  t: Translate
  quote: QuoteView
  rows: StoredRow[]
  reasons: SummaryReason[]
  target: PriceTarget
  body: ReturnType<typeof targetBodyOfInput>
  preview: PreviewResponse
}

/** Reads the quote and its adjustments, builds the body and previews it. Throws (no card) on a conflict or pricing error. */
async function preparePrice(tool: CpqAiToolDefinition, ctx: McpToolContext, input: SetLinePriceInput): Promise<PreparedPrice> {
  const t = await toolTranslate()
  const runner = toolRunner(tool, ctx)
  const quote = await readQuote(t, runner, input.quoteId)
  const line = (quote.lines ?? []).find((entry) => entry.lineId === input.lineId)
  if (!line) throw new Error(`Line "${input.lineId}" is not on quote ${quote.quoteNumber ?? input.quoteId}. Read the quote with cpq.get_quote and use one of its lineIds.`)
  if (input.appliesTo === 'charge' && !(line.charges ?? []).some((charge) => charge.chargeCode === input.chargeCode)) {
    throw new Error(`"${line.offeringName ?? 'This line'}" has no charge with code "${input.chargeCode}". Use a chargeCode from cpq.get_quote.`)
  }
  const { rows, reasons } = await readAllRows(t, runner, quote.id)
  const body = targetBodyOfInput(input, quote.currencyCode ?? null)
  const response = await runner.run<PreviewResponse>({
    method: 'POST', path: `/cpq/quotes/${seg(quote.id)}/price-adjustments/target/preview`, body: { ...body, expectedRevision: quote.pricingRevision ?? 0 },
  })
  if (!response.success || !response.data) throw refusal(t, response, t('cpq.ai.priceTool.previewFailed', 'The price could not be previewed'))
  const problems = previewProblems(t, quote, rows, response.data.errors ?? [])
  if (problems.length) throw new Error(t('cpq.ai.priceTool.notProposed', 'Not proposed: {problems}', { problems: problems.join(' ') }))
  return { t, quote, rows, reasons, target: body.target, body, preview: response.data }
}

function dealValue(quote: QuoteView | undefined): number | null {
  const value = quote?.pricingSummary?.dealValue?.offer
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** The approval card: names, every phase with its resulting price, the deal value change, the reason and warnings. */
export function priceCard(prepared: PreparedPrice) {
  const { t, quote, rows, reasons, target, body, preview } = prepared
  const names = targetLabels(t, quote, target)
  const previewQuote = preview.quote ?? quote
  const current = stateText(t, targetState(rowsOnTarget(rows, target)))
  const currency = quote.currencyCode ?? null
  const before = dealValue(quote), after = dealValue(preview.quote)
  const change = before !== null && after !== null ? after - before : null
  const reasonLabel = body.reasonCode ? reasonText(t, body.reasonCode, reasons.find((reason) => reason.value === body.reasonCode)?.label) : null
  const warnings = aboveStandardCharges(t, previewQuote, target).map((charge) => t('cpq.ai.priceTool.aboveStandard', '{charge}: priced above the standard price', { charge }))
  return {
    before: {
      price: current ?? t('cpq.ai.priceTool.noNegotiatedPrice', 'Standard price (no negotiated price)'),
      dealValue: before !== null ? moneyText(before, currency) : null,
    },
    after: {
      quote: quote.quoteNumber ?? null,
      customer: quote.customerName ?? null,
      line: names.lineName,
      appliesTo: names.appliesTo,
      price: bodyPriceLines(t, previewQuote, target, body.phases, body.then),
      dealValue: after !== null
        ? `${moneyText(after, currency)}${change !== null && change !== 0 ? ` (${change > 0 ? '+' : '-'}${moneyText(Math.abs(change), currency)})` : ''}`
        : null,
      ...(reasonLabel ? { reason: body.reasonNote ? `${reasonLabel}: ${body.reasonNote}` : reasonLabel } : {}),
      ...(warnings.length ? { warnings } : {}),
    },
    display: {
      fieldLabels: {
        quote: t('cpq.ai.priceTool.fields.quote', 'Quote'),
        customer: t('cpq.ai.priceTool.fields.customer', 'Customer'),
        line: t('cpq.ai.priceTool.fields.line', 'Line'),
        appliesTo: t('cpq.ai.priceTool.fields.appliesTo', 'Applies to'),
        price: t('cpq.ai.priceTool.fields.price', 'Price'),
        dealValue: t('cpq.ai.priceTool.fields.dealValue', 'Deal value'),
        reason: t('cpq.ai.priceTool.fields.reason', 'Reason'),
        warnings: t('cpq.ai.priceTool.fields.warnings', 'Check before confirming'),
      },
    },
  }
}

export type SetLinePriceOutput = {
  quote: ReturnType<typeof quoteHeader> & { dealValue: string | null }
  target: TargetView | null
}

let setLinePriceTool: CpqAiToolDefinition
setLinePriceTool = defineCpqApiTool<SetLinePriceInput, { quote?: QuoteView; adjustments?: StoredRow[] }, SetLinePriceOutput>({
  name: 'cpq.set_line_price',
  displayName: 'Set a quote line price (one price or ramp deal)',
  description:
    'Set the negotiated price of one target of a quote line: one price every month, or a ramp deal (price phases from month 1, e.g. 1 month free, then 3 months 50% off, then a Then price or back to the regular price). It replaces everything on that target in one undoable write; phases [] and then null remove it. The server previews it first: a conflict with another target or a pricing error is refused before any card, with the reason in plain words. Otherwise the operator sees an approval card with the quote, customer, line, every phase with its resulting price, the deal value change, the reason and any above-standard warning. Only on quotes in new, incomplete or ready. Read the quote (cpq.get_quote) and the reasons (cpq.list_price_adjustments) first; after the operator confirms, read the quote again before the next write. Returns { quote, target } after the change.',
  inputSchema: setLinePriceInput,
  // cpq.quotes.view: the preview reads the quote and its adjustments.
  requiredFeatures: ['cpq.quotes.manage', 'cpq.quotes.adjust_price', 'cpq.quotes.view'],
  isMutation: true,
  loadBeforeRecord: async (rawInput, ctx) => {
    const input = setLinePriceInput.parse(rawInput)
    const prepared = await preparePrice(setLinePriceTool, ctx, input)
    const card = priceCard(prepared)
    return { recordId: prepared.quote.id, entityType: QUOTE_ENTITY, recordVersion: quoteRecordVersion(prepared.quote), ...card }
  },
  toOperation: async (input, ctx) => {
    // Preview again at confirm time: a conflict that appeared since the card is refused before the write.
    const prepared = await preparePrice(setLinePriceTool, ctx, input)
    return {
      method: 'PUT',
      path: `/cpq/quotes/${seg(prepared.quote.id)}/price-adjustments/target`,
      body: { ...prepared.body, expectedRevision: prepared.quote.pricingRevision ?? 0 },
    }
  },
  mapResponse: async (response, input, ctx: AiToolExecutionContext) => {
    const t = await toolTranslate()
    const runner = createAiApiOperationRunner(ctx) as Runner
    const quote = response.data?.quote ?? await readQuote(t, runner, input.quoteId)
    const { rows, reasons } = await readAllRows(t, runner, quote.id)
    const target = targetOfInput(input)
    const [view] = describeTargets(t, quote, rowsOnTarget(rows, target), reasons)
    const value = dealValue(quote)
    return { quote: { ...quoteHeader(quote), dealValue: value !== null ? moneyText(value, quote.currencyCode) : null }, target: view ?? null }
  },
})

export const priceAdjustmentsAiTools: CpqAiToolDefinition[] = [listPriceAdjustmentsTool, setLinePriceTool]

/** Names of the write tools (the ones gated by the approval card). */
export const CPQ_PRICE_MUTATION_TOOL_NAMES: readonly string[] = priceAdjustmentsAiTools.filter((tool) => tool.isMutation === true).map((tool) => tool.name)

export default priceAdjustmentsAiTools
