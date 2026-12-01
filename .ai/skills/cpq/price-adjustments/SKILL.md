---
name: cpq-price-adjustments
description: Negotiated (manual) price adjustments on CPQ quotes in `packages/cpq` - the offer price on top of list and standard, charge- and line-level discounts and overrides, the price waterfall, deal value and discount depth, the `cpq.quotes.adjust_price` feature, the `cpq.manual_price_adjustments` toggle, the reason dictionary, undoable adjustment commands, pricing revisions, and the `cpq.quote.pricing_changed` / `cpq.quote.status_changed` events used for approvals. Load when touching `services/priceAdjustments/`, `commands/price-adjustments.ts`, `api/quotes/[quoteId]/price-adjustments/`, `CpqQuotePriceAdjustment`, or the quote page's adjustment UI.
---

# CPQ - Price adjustments

Paths are relative to `packages/cpq/src/modules/cpq/` unless they start at the repo root.

## Mandatory reading

1. [`manuals/cpq-price-adjustments.md`](../../../../manuals/cpq-price-adjustments.md): the three prices, operator rules, permissions, approval recipe, API
2. `.ai/specs/2026-11-10-cpq-manual-price-adjustments.md` and `.ai/specs/2026-11-10-cpq-quote-pricing-integrity.md`: design and integrity rules
3. [`../pricing/SKILL.md`](../pricing/SKILL.md): how list and standard prices are produced
4. `.ai/lessons/cpq.md`

## Model

```
List      price engine (table, tiers, volume)          cpqPricingService
Standard  List after price rules (origin: rule)         cpqPricingService
Offer     Standard after one manual adjustment          resolveManualAdjustments
          (origin: manual) - converted and billed
```

The charge's `adjustments[]` holds both rule and manual entries; the UI draws
it as a waterfall (`components/PriceWaterfall.tsx`,
`components/ChargeBreakdownTable.tsx`, `components/PricingSummaryCard.tsx`).

## Canonical files

| Concern | File |
|---|---|
| Entity | `data/entities.ts`: `CpqQuotePriceAdjustment` (`cpq_quote_price_adjustments`) |
| Input / patch schemas, error codes, constants | `data/price-adjustments.ts`: `cpqPriceAdjustmentInputSchema`, `cpqPriceAdjustmentPatchSchema`, `ADJUSTMENT_TOGGLE` (`cpq.manual_price_adjustments`), `REASON_DICTIONARY` (`cpq.price_adjustment_reason`) |
| Service (DI `cpqAdjustmentService`) | `services/priceAdjustments/adjustmentService.ts`: `list`, `reasons`, `preview`, `create`, `update`, `remove`, `undo` |
| Pure pricing | `services/priceAdjustments/resolveManualAdjustments.ts` (most specific valid adjustment wins, evaluated against standard), `chargeWaterfall.ts`, `pricingSnapshot.ts` (`computeWaterfallSummary`) |
| Write path | `services/priceAdjustments/quotePricingWrite.ts` (`withQuotePricingWrite`: locks the quote aggregate, checks `pricingRevision`, recalculates, emits events after commit) |
| Events | `services/priceAdjustments/quotePricingEvents.ts` (`emitQuoteWriteEvents`) |
| Lifecycle | `services/priceAdjustments/quoteAdjustmentLifecycle.ts` (`cloneQuoteAdjustments`, `removeQuoteLineTree`), `loadQuoteAdjustments.ts` |
| Conversion guard | `services/priceAdjustments/storedAdjustmentFailure.ts` (conversion checks the stored snapshot, no re-pricing) |
| Undoable commands | `commands/price-adjustments.ts`: `cpq.quote_price_adjustment.create` / `.update` / `.delete` |
| Routes | `api/quotes/[quoteId]/price-adjustments/` (GET list, POST create), `[adjustmentId]/` (PATCH, DELETE), `preview/` (POST); writes go through `api/_helpers/adjustmentCommandRoute.ts` |
| Defaults / CLI | `lib/priceAdjustmentDefaults.ts` (toggle + reason dictionary), `yarn mercato cpq seed-price-adjustments` |
| View helpers | `lib/priceAdjustmentView.ts`, `lib/quoteSummaryView.ts` |
| UI | `backend/cpq/quotes/[id]/_components/PriceAdjustmentsPanel.tsx`, `PriceAdjustmentDialog.tsx`, `usePriceAdjustments.tsx`, `priceAdjustmentContext.tsx` |
| Demo data | `src/modules/demo_gix/seeds/price-adjustment-examples.ts` |

## Rules (enforced in code; do not relax without a spec)

- **Two gates.** Writes need `cpq.quotes.manage` + `cpq.quotes.adjust_price`
  (route `requireFeatures` and again in the command) and the tenant toggle
  `cpq.manual_price_adjustments` on (`403` when off). Reads need
  `cpq.quotes.view`. Stored adjustments keep pricing when the toggle is off.
- **Levels and types.** `level: 'charge'` (needs `chargeCode`) or
  `level: 'line'` (only `discount_percent`). Types: `discount_percent`,
  `discount_absolute`, `price_override`; absolute amounts need
  `currencyCode`; reason `other` needs `reasonNote`.
- **One adjustment per charge, never compounding.** Charge beats line,
  line beats inherited bundle discount. Never above standard
  (`ABOVE_STANDARD`). Usage charges and ARC mirror lines are not eligible
  (`LINE_NOT_ELIGIBLE`).
- **Optimistic concurrency.** Every write may send `expectedRevision`; a
  mismatch with the quote's `pricingRevision` answers `409 STALE_REVISION`.
- **Locked after submission.** Editable only while the quote is New /
  Incomplete / Ready; an invalid adjustment can still be deleted.
- **Invalid is kept, not applied.** It falls back to the next valid price
  and the line becomes incomplete; conversion refuses it
  (`422 ADJUSTMENT_INVALID`).
- **Conversion copies the stored waterfall**; it never re-prices.
- **Clone copies adjustments; removing a line removes its tree's adjustments.**
  If you add a new quote-side entity, extend clone the same way.

## Undo

Every write runs as an undoable command. The undo payload carries `before`
and `after` snapshots, parsed by `snapshotSchema` in
`commands/price-adjustments.ts`. That schema is non-strict, so:

- **A new column on `cpq_quote_price_adjustments` must be added to
  `snapshotSchema` and `adjustmentSnapshot()`** or undo silently drops it.
- Undo refuses when the row changed since the action (`409`).
- Undo re-checks RBAC and scope; it never trusts the stored actor.

## Events and approvals

Each committed pricing write emits `cpq.quote.pricing_changed` (cause
`adjustment` / `line` / `recalculate` / `clone`) and, when the status moved,
`cpq.quote.status_changed`, with `dealValue`, `discountDepth.*`,
`pricingRevision` and `snapshotHash`. CPQ does not decide who approves a
discount: projects wire approvals in Workflows on these events (manual
"Approvals" section). Payload fields are a public contract: see
[`../SKILL.md`](../SKILL.md) "Events and the billing connector".

## AI tools

The adjustment routes have no AI tool yet. Adding one follows
[`../../mcp-tools/SKILL.md`](../../mcp-tools/SKILL.md): a write tool in
`ai-tools/`, flagged destructive, approval-card gated, added to the
`cpq.quoting_assistant` allowlist in `ai-agents.ts`.

## Tests

| Test file | Covers |
|---|---|
| `services/__tests__/adjustmentService.test.ts` | service rules, toggle, revision, eligibility |
| `services/__tests__/resolveManualAdjustments.test.ts`, `chargeWaterfall.test.ts`, `pricingSnapshot.test.ts` | pure pricing and summary |
| `services/__tests__/quoteAdjustmentPricing.test.ts`, `quotePricingWrite.test.ts`, `quotePricingIsolation.test.ts`, `quotePricingEvents.test.ts`, `quoteEventsService.test.ts` | write path, locking, events |
| `services/__tests__/quoteAdjustmentLifecycle.test.ts`, `quoteCloneAdjustments.test.ts`, `quoteDetachTargetAdjustments.test.ts`, `storedAdjustmentFailure.test.ts` | clone, removal, ARC detach, conversion guard |
| `commands/__tests__/price-adjustments.test.ts` | commands and undo |
| `api/__tests__/adjustmentRoutes.test.ts` | routes, guards, error shapes |
| `data/__tests__/price-adjustments.test.ts`, `price-adjustment-migration.test.ts` | schemas, migration |
| `lib/__tests__/priceAdjustmentDefaults.test.ts`, `priceAdjustmentView.test.ts` | defaults, view model |

## Self-review checklist

- [ ] Writes only through `cpqAdjustmentService` inside `withQuotePricingWrite`
- [ ] New column: migration, `snapshotSchema`, `adjustmentSnapshot()`, clone path
- [ ] New error code added to `data/price-adjustments.ts` and handled in the dialog
- [ ] Events still emitted after commit, payload change recorded in `packages/cpq/MIGRATION.md`
- [ ] `manuals/cpq-price-adjustments.md` updated if operator behaviour changed
- [ ] Generic CPQ Definition of Done in [`../SKILL.md`](../SKILL.md)
