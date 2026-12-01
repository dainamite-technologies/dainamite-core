import { z } from 'zod'
import { resolvedPriceAdjustmentSchema, targetPreviewErrorSchema } from '../../data/price-adjustments'

/** A stored adjustment as the API returns it (`adjustmentSnapshot`). */
export const adjustmentSnapshotDocSchema = resolvedPriceAdjustmentSchema.extend({
  quoteConfigurationId: z.string().uuid(),
  quoteId: z.string().uuid(),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
  createdByUserId: z.string().uuid(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  deletedAt: z.string().datetime().nullable(),
  isActive: z.boolean(),
})

/** List / order read: the snapshot plus the author resolved on the server (D7). */
export const adjustmentListItemDocSchema = adjustmentSnapshotDocSchema.extend({
  createdByName: z.string().nullable().describe('The author\'s name; null when unknown (show the email, then the id).'),
  createdByEmail: z.string().nullable(),
})

/** Order read (D8): list item plus the reason label from the dictionary. */
export const orderAdjustmentDocSchema = adjustmentListItemDocSchema.extend({
  reasonLabel: z.string().nullable().describe('Label of reasonCode in cpq.price_adjustment_reason; null when the entry is gone.'),
})

/** The repriced quote (`QuoteResult`); documented loosely, its shape is the GET /api/cpq/quotes/{id} body. */
export const quoteResultDocSchema = z.object({ id: z.string(), pricingRevision: z.number().optional() }).passthrough()

export const targetWriteResponseSchema = z.object({
  adjustments: z.array(adjustmentSnapshotDocSchema).describe('The target\'s rows after the write, in month order.'),
  quote: quoteResultDocSchema,
})

const LINE = '6c1f0c2e-9a52-4a3e-9d7b-1f1b5a7c2d10'

/**
 * A ramp deal on a line's recurring total (USD 100 a month): month 1 free,
 * months 2-4 at 50% off, then 110 a month to the end (above standard).
 */
export const rampDealRequestExample = {
  target: { level: 'line', quoteLineId: LINE, chargeTypeFilter: 'mrc' },
  phases: [
    { months: 1, adjustmentType: 'price_override', value: 0, name: 'Free trial' },
    { months: 3, adjustmentType: 'discount_percent', value: 50, name: '50% off' },
  ],
  then: { adjustmentType: 'price_override', value: 110 },
  currencyCode: 'USD',
  reasonCode: 'promotion',
  reasonNote: null,
  expectedRevision: 7,
}

const rampRow = (id: string, fields: Record<string, unknown>) => ({
  id, level: 'line', quoteLineId: LINE, chargeTypeFilter: 'mrc', currencyCode: 'USD', reasonCode: 'promotion', reasonNote: null,
  windowKind: 'relative', createdByUserId: '3b2a1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d', createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z',
  deletedAt: null, isActive: true, ...fields,
})

/** The PUT response of `rampDealRequestExample` (quote shortened). */
export const rampDealResponseExample = {
  adjustments: [
    rampRow('0f6c2a1e-1111-4a3e-9d7b-1f1b5a7c2d10', { adjustmentType: 'price_override', value: 0, fromMonth: 1, toMonth: 1, phaseName: 'Free trial' }),
    rampRow('0f6c2a1e-2222-4a3e-9d7b-1f1b5a7c2d10', { adjustmentType: 'discount_percent', value: 50, currencyCode: null, fromMonth: 2, toMonth: 4, phaseName: '50% off' }),
    rampRow('0f6c2a1e-3333-4a3e-9d7b-1f1b5a7c2d10', { adjustmentType: 'price_override', value: 110, fromMonth: 5, toMonth: null, phaseName: null }),
  ],
  quote: {
    id: 'a1b2c3d4-0000-4a3e-9d7b-1f1b5a7c2d10', pricingRevision: 8,
    lines: [{ lineId: LINE, charges: [{ chargeCode: 'MONTHLY_FEE', chargeType: 'mrc', unitPrice: 110, totalPrice: 110, schedule: [
      { fromMonth: 1, toMonth: 1, unitPrice: 0, totalPrice: 0, standardUnitPrice: 100, standardTotalPrice: 100, source: 'manual', name: 'Free trial', adjustmentType: 'price_override', adjustmentValue: 0 },
      { fromMonth: 2, toMonth: 4, unitPrice: 50, totalPrice: 50, standardUnitPrice: 100, standardTotalPrice: 100, source: 'manual', name: '50% off', adjustmentType: 'discount_percent', adjustmentValue: 50 },
      { fromMonth: 5, toMonth: null, unitPrice: 110, totalPrice: 110, standardUnitPrice: 100, standardTotalPrice: 100, source: 'manual', name: null, adjustmentType: 'price_override', adjustmentValue: 110 },
    ] }] }],
  },
}

/** Preview of the same ramp while a One price already sits on "Whole line · all charges": the overlap is reported, not thrown. */
export const rampDealPreviewExample = {
  quote: { id: 'a1b2c3d4-0000-4a3e-9d7b-1f1b5a7c2d10', pricingRevision: 7, lines: [] },
  errors: [{ adjustmentId: 'c0ffee00-0000-4a3e-9d7b-1f1b5a7c2d10', code: 'ADJUSTMENT_OVERLAP', conflictsWith: '0f6c2a1e-9999-4a3e-9d7b-1f1b5a7c2d10', fromMonth: 1, toMonth: 1 }],
}

/** 422 codes of a target write (and of the preview, for what it throws). */
export const TARGET_WRITE_422 = 'LINE_NOT_ELIGIBLE, PHASE_RECURRING_ONLY, PHASE_PAST_TERM, PHASE_TOO_MANY, MERGED_PHASES_TOO_MANY (the line would carry more than 12 merged price phases, the billing cap), PHASE_LENGTH_INVALID, PHASE_VALUE_REQUIRED, ' +
  'REASON_NOT_FOUND (also a missing reason), REASON_NOTE_REQUIRED, CHARGE_TYPE_REQUIRED, CURRENCY_REQUIRED, INVALID_PERCENT, INVALID_AMOUNT; `stepIndex` points at the step (`phases.length` = then)'

export const targetPreviewResponseSchema = z.object({
  quote: quoteResultDocSchema,
  errors: z.array(targetPreviewErrorSchema).describe('Errors of the draft rows (temporary ids); any error blocks Save.'),
})
