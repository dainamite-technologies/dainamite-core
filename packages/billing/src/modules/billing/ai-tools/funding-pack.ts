/**
 * Funded prepaid tools (spec 2026-12-10, UC-B2):
 *
 * - `billing.get_account_funding` (read): wallet reservation and funding
 *   state, `GET /api/billing/accounts/{id}/funding`.
 * - `billing.preview_reservation` (read): requirement after proposed item
 *   changes, `POST /api/billing/accounts/{id}/reservation/preview` (writes
 *   nothing).
 * - `billing.increase_reservation` / `billing.release_reservation_increase`
 *   (mutations, approval card first, see `mutation-pack.ts` for the contract):
 *   `POST .../reservation/increase` and `.../reservation/release-increase`.
 */
import { z } from 'zod'
import { defineAiTool } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-tool-definition'
import type { AiToolLoadBeforeSingleRecord } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'
import {
  assertApprovedMutation,
  assertTenantScope,
  failureMessage,
  isNotFound,
  isoDateInput,
  runBillingOperation,
} from './_shared'
import { billingEntityIds } from '../data/entityIds'
import { BILLING_ITEM_TYPES, CHARGE_TIMINGS } from '../data/validators'
import { asBillingTool, type BillingAiToolDefinition } from './types'

export const FUNDING_VIEW_FEATURE = 'billing.funding.view'
export const FUNDING_MANAGE_FEATURE = 'billing.funding.manage'

type Figures = Record<string, unknown>

/* ------------------------------------------------------------------------ */
/*  billing.get_account_funding                                              */
/* ------------------------------------------------------------------------ */

export const getAccountFundingInput = z.object({
  accountId: z.string().uuid().describe('Prepaid billing account id (UUID).'),
})
export type GetAccountFundingInput = z.infer<typeof getAccountFundingInput>
export type GetAccountFundingOutput = { found: false; accountId: string } | { found: true; funding: Figures }

const GET_FUNDING = { name: 'billing.get_account_funding', requiredFeatures: [FUNDING_VIEW_FEATURE] }

export const getAccountFundingTool = defineAiTool<GetAccountFundingInput, GetAccountFundingOutput>({
  name: GET_FUNDING.name,
  displayName: 'Get prepaid funding',
  description:
    'Wallet reservation of a prepaid account: { mode, state, graceUntil, unfundedFrom, reservation, amountNeeded }. ' +
    'With mode off the rest is null. reservation = { periodStart, periodEnd, total (balance), requirement (what the ' +
    'next close debits), reserved, available (balance - reserved), shortfall, status (open | projected) }. ' +
    'state: not_started, funded, or null when unfunded. Returns { found: false } when the account is missing.',
  inputSchema: getAccountFundingInput,
  requiredFeatures: [...GET_FUNDING.requiredFeatures],
  tags: ['read', 'billing'],
  handler: async (rawInput, ctx) => {
    assertTenantScope(ctx)
    const input = getAccountFundingInput.parse(rawInput)
    const response = await runBillingOperation<Figures>(ctx, GET_FUNDING, {
      method: 'GET',
      path: `/billing/accounts/${input.accountId}/funding`,
    })
    if (!response.success) {
      if (isNotFound(response)) return { found: false, accountId: input.accountId }
      throw new Error(failureMessage(response, `Failed to load the funding of billing account ${input.accountId}`))
    }
    return { found: true, funding: response.data ?? {} }
  },
})

/* ------------------------------------------------------------------------ */
/*  billing.preview_reservation                                              */
/* ------------------------------------------------------------------------ */

const previewItemInput = z
  .object({
    type: z.enum(BILLING_ITEM_TYPES).describe('recurring = charged every period; one_time = charged once; usage adds nothing.'),
    billStartDate: isoDateInput.describe('YYYY-MM-DD: first day the item is billed.'),
    billEndDate: isoDateInput.optional().describe('YYYY-MM-DD: last day (optional).'),
    description: z.string().trim().min(1).max(500).optional(),
    rateJson: z
      .record(z.string(), z.unknown())
      .describe('Price: { unit_price } for recurring, { amount } for one_time.'),
    taxRate: z.number().min(0).max(100).optional().describe('VAT % (default: the organization default rate).'),
    chargeTiming: z.enum(CHARGE_TIMINGS).optional().describe('Recurring only: in_advance (default) or in_arrears.'),
    prorate: z.boolean().optional(),
  })
  .strict()

export const previewReservationInput = z
  .object({
    accountId: z.string().uuid().describe('Prepaid billing account id (UUID).'),
    addItems: z.array(previewItemInput).max(20).optional().describe('Items the change would add.'),
    endItems: z
      .array(z.object({ itemId: z.string().uuid(), endDate: isoDateInput }).strict())
      .max(20)
      .optional()
      .describe('Existing items the change would end, with their last day.'),
  })
  .strict()
export type PreviewReservationInput = z.infer<typeof previewReservationInput>

const PREVIEW = { name: 'billing.preview_reservation', requiredFeatures: [FUNDING_VIEW_FEATURE] }

export const previewReservationTool = defineAiTool<PreviewReservationInput, Figures>({
  name: PREVIEW.name,
  displayName: 'Preview prepaid reservation',
  description:
    'Without writing anything, the requirement of the open period of a prepaid account after proposed item additions ' +
    'and endings: { periodStart, periodEnd, requirement, requirementIncrease, reserved, available, total, amountNeeded }. ' +
    'requirementIncrease is the amount to reserve for the change; amountNeeded is the money that must still arrive.',
  inputSchema: previewReservationInput,
  requiredFeatures: [...PREVIEW.requiredFeatures],
  tags: ['read', 'billing'],
  handler: async (rawInput, ctx) => {
    assertTenantScope(ctx)
    const input = previewReservationInput.parse(rawInput)
    const response = await runBillingOperation<Figures>(ctx, PREVIEW, {
      method: 'POST',
      path: `/billing/accounts/${input.accountId}/reservation/preview`,
      body: { addItems: input.addItems ?? [], endItems: input.endItems ?? [] },
    })
    if (!response.success) throw new Error(failureMessage(response, 'Failed to preview the reservation'))
    return response.data ?? {}
  },
})

/* ------------------------------------------------------------------------ */
/*  billing.increase_reservation                                             */
/* ------------------------------------------------------------------------ */

export const increaseReservationInput = z
  .object({
    accountId: z.string().uuid().describe('Prepaid billing account id (UUID).'),
    amount: z.number().finite().positive().describe('Amount to reserve on top of the current reservation.'),
    reason: z.string().trim().min(1).max(255).describe('Why the money is reserved, e.g. the planned upgrade.'),
    idempotencyKey: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .describe('Unique key of this increase; repeating it changes nothing, and release-increase undoes it.'),
  })
  .strict()
export type IncreaseReservationInput = z.infer<typeof increaseReservationInput>

const INCREASE = { name: 'billing.increase_reservation', requiredFeatures: [FUNDING_MANAGE_FEATURE] }

export const increaseReservationTool = defineAiTool<IncreaseReservationInput, Figures>({
  name: INCREASE.name,
  displayName: 'Increase prepaid reservation',
  description:
    'Reserve more of the wallet of a prepaid account (funding mode reserve). Succeeds only when the available money ' +
    'covers the amount; otherwise nothing changes and the error carries the shortfall. Idempotent on idempotencyKey. ' +
    'Requires the operator to approve the preview card. Returns { reserved, available, shortfall, requirement, total, replayed, released }.',
  inputSchema: increaseReservationInput,
  requiredFeatures: [...INCREASE.requiredFeatures],
  tags: ['write', 'billing'],
  isMutation: true,
  isDestructive: true,
  loadBeforeRecord: async (rawInput): Promise<AiToolLoadBeforeSingleRecord | null> => {
    const input = increaseReservationInput.parse(rawInput)
    return {
      recordId: input.accountId,
      entityType: billingEntityIds.account,
      recordVersion: null,
      before: {},
      after: { amount: input.amount, reason: input.reason, idempotencyKey: input.idempotencyKey },
      display: { fieldLabels: { amount: 'Amount to reserve', reason: 'Reason', idempotencyKey: 'Idempotency key' } },
    }
  },
  handler: async (rawInput, ctx) => {
    assertTenantScope(ctx)
    assertApprovedMutation(ctx, INCREASE.name)
    const input = increaseReservationInput.parse(rawInput)
    const response = await runBillingOperation<Figures>(ctx, INCREASE, {
      method: 'POST',
      path: `/billing/accounts/${input.accountId}/reservation/increase`,
      body: { amount: input.amount, reason: input.reason, idempotencyKey: input.idempotencyKey },
    })
    if (!response.success) throw new Error(failureMessage(response, 'Failed to increase the reservation'))
    return response.data ?? {}
  },
})

/* ------------------------------------------------------------------------ */
/*  billing.release_reservation_increase                                     */
/* ------------------------------------------------------------------------ */

export const releaseReservationIncreaseInput = z
  .object({
    accountId: z.string().uuid().describe('Prepaid billing account id (UUID).'),
    idempotencyKey: z.string().trim().min(1).max(255).describe('Key of the increase to undo.'),
  })
  .strict()
export type ReleaseReservationIncreaseInput = z.infer<typeof releaseReservationIncreaseInput>

const RELEASE = { name: 'billing.release_reservation_increase', requiredFeatures: [FUNDING_MANAGE_FEATURE] }

export const releaseReservationIncreaseTool = defineAiTool<ReleaseReservationIncreaseInput, Figures>({
  name: RELEASE.name,
  displayName: 'Release reservation increase',
  description:
    'Undo one reservation increase of a prepaid account (by its idempotencyKey), once; a repeat changes nothing. ' +
    'Requires the operator to approve the preview card. Returns { reserved, available, shortfall, requirement, total, replayed, released }.',
  inputSchema: releaseReservationIncreaseInput,
  requiredFeatures: [...RELEASE.requiredFeatures],
  tags: ['write', 'billing'],
  isMutation: true,
  isDestructive: true,
  loadBeforeRecord: async (rawInput): Promise<AiToolLoadBeforeSingleRecord | null> => {
    const input = releaseReservationIncreaseInput.parse(rawInput)
    return {
      recordId: input.accountId,
      entityType: billingEntityIds.account,
      recordVersion: null,
      before: { idempotencyKey: input.idempotencyKey },
      after: { idempotencyKey: input.idempotencyKey, released: true },
      display: { fieldLabels: { idempotencyKey: 'Idempotency key', released: 'Released' } },
    }
  },
  handler: async (rawInput, ctx) => {
    assertTenantScope(ctx)
    assertApprovedMutation(ctx, RELEASE.name)
    const input = releaseReservationIncreaseInput.parse(rawInput)
    const response = await runBillingOperation<Figures>(ctx, RELEASE, {
      method: 'POST',
      path: `/billing/accounts/${input.accountId}/reservation/release-increase`,
      body: { idempotencyKey: input.idempotencyKey },
    })
    if (!response.success) throw new Error(failureMessage(response, 'Failed to release the reservation increase'))
    return response.data ?? {}
  },
})

export const fundingAiTools: BillingAiToolDefinition[] = [
  asBillingTool(getAccountFundingTool),
  asBillingTool(previewReservationTool),
  asBillingTool(increaseReservationTool),
  asBillingTool(releaseReservationIncreaseTool),
]

export default fundingAiTools
