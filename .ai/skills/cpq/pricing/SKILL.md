---
name: cpq-pricing
description: Pricing engine work in CPQ (`packages/cpq`) - pricing tables, dimensions and price columns, charge definitions (NRC/MRC/usage, charge model flat/per_unit/volume/tiered), price rules (discount/surcharge/override with applicability conditions), tier breakdowns, and the calculate-price API. Load when modifying anything that resolves the list or standard price of a quote line, or when designing a new pricing dimension. Negotiated manual adjustments are in cpq/price-adjustments.
---

# CPQ - Pricing

Paths are relative to `packages/cpq/src/modules/cpq/` unless they start at the repo root.

## Canonical files

| Concern | File |
|---|---|
| Pricing service | [`services/cpqPricingService.ts`](../../../../packages/cpq/src/modules/cpq/services/cpqPricingService.ts) |
| Validation that runs alongside pricing | [`services/cpqValidationService.ts`](../../../../packages/cpq/src/modules/cpq/services/cpqValidationService.ts) |
| Charge pricing normalisation | `data/charge-pricing.ts` (`normalizeChargePricing`) |
| Entities | `data/entities.ts`: `CpqPricingTable` (`dimensions`, `priceColumns`), `CpqPricingTableEntry` (`dimensionValues`, `tierNumber`, `rangeFrom/To`, `prices`), `CpqProductCharge` (`chargeType`, `chargeModel`, `pricingMethod`, `pricingTableId`, `priceColumnKey`), `CpqPriceRule` |
| Service types | `services/types.ts`: `PricingSummary`, `RuleAdjustment`, `TierBreakdown`, `ResolvedCharge` |
| API routes | `api/pricing-tables/`, `api/pricing-table-entries/`, `api/price-rules/`, `api/product-charges/`, `api/quotes/price/` |
| AI tools | `ai-tools/pricing-pack.ts` |
| Backend pages | `backend/cpq/pricing/` (+ `[id]`), `backend/cpq/price-rules/` (+ `[id]`) |

## Mandatory reading before code changes

1. [`manuals/xd-186-pricing-tables.md`](../../../../manuals/xd-186-pricing-tables.md): pricing-table model and dimensions
2. [`manuals/xd-187-calculate-price-api.md`](../../../../manuals/xd-187-calculate-price-api.md): public price-calculation contract
3. [`manuals/xd-188-price-rules.md`](../../../../manuals/xd-188-price-rules.md): rule types, scopes, sort order
4. [`manuals/xd-217-tiered-pricing-and-price-rules.md`](../../../../manuals/xd-217-tiered-pricing-and-price-rules.md): tier breakdowns
5. [`specs/implementation/xd-186-pricing-tables.md`](../../../../specs/implementation/xd-186-pricing-tables.md), [`xd-187-calculate-price-api.md`](../../../../specs/implementation/xd-187-calculate-price-api.md), [`xd-188-price-rules.md`](../../../../specs/implementation/xd-188-price-rules.md)

## Domain rules

- **Charges** are typed NRC (one-off), MRC (recurring) or usage, and carry a
  pricing method (fixed, table, flat, tiered, per_unit). A charge code is
  unique per offering (`migrations/Migration20260331000000_cpq_charge_unique_per_offering.ts`).
- **Pricing tables** declare `dimensions` and named `priceColumns`; entries
  are matched by `dimensionValues` (e.g. `port_size`, `data_centre`), tiered
  entries by `tierNumber` / range. The matcher is in `cpqPricingService`.
- **The engine only uses a live table.** `calculateCharge` looks the table up
  with `isActive: true` and `deletedAt: null`; a missing, soft-deleted or
  inactive table returns price 0 flagged `pricingUnavailable` (entries never
  loaded). Flagged charges are skipped by price rules and totals, make the
  quote line incomplete with `V-LINE-2` (`lib/lineCompleteness.ts`), and show
  in `pricingErrors` of `POST /api/cpq/quotes/price`; the quote transitions
  to `with_customer` / `accepted`, conversion and order activation refuse
  them with 422 `PRICING_UNAVAILABLE` (`lib/unpricedCharges.ts`). Never sum or bill a
  flagged charge as a real 0. Entries are not cascade-deleted with the table, and need not be.
  `product-charges` POST (and PUT when the id changes) refuse a soft-deleted
  or unknown `pricingTableId` with `400 V-CHG-4` (inactive is allowed). See G-PT-7 in
  `specs/implementation/xd-186-pricing-tables.md`.
- **Price rules** apply after the table lookup, **in `sortOrder` ascending**
  (`applyPriceRules`). A rule is global or scoped to one offering, can filter
  by `chargeCodeFilter` / `chargeTypeFilter`, and runs only when its
  `applicabilityCondition` matches the configuration. Five `ruleType`s:
  `discount_percent`, `discount_absolute`, `surcharge_percent`,
  `surcharge_absolute`, `price_override`.
- **Pricing configuration** (what conditions and dimensions read) is built by
  `buildPricingConfiguration` (`lib/pricingContext.ts`) at the three merge
  points of `cpqQuotingService` (add line, update line, recalc): `quote_type`
  (the quote's type: `new`, `amend`, `renew`, `cancel`), then `quoteContext`,
  then the offering's design-time values, then the line configuration, later
  sources winning. `quote_type` is a documented public key (package README,
  "Pricing context"); do not drop it or change its values without a major.
- **Three prices**: list (engine), standard (after rules), offer (after
  negotiated adjustments). Rules produce the standard price; offer belongs
  to [`../price-adjustments/SKILL.md`](../price-adjustments/SKILL.md).
- **Tier breakdowns** (`TierBreakdown`) and rule adjustments (`RuleAdjustment`)
  are returned so the UI can explain the price. Keep them populated.
- **Calculate-price API is a public contract** (`api/quotes/price/route.ts`,
  also used by the AI tool). No breaking change without a major version,
  a changeset and an entry in `packages/cpq/MIGRATION.md`.

## Common tasks

### Add a new pricing dimension

1. Add it to the table's `dimensions` (jsonb; no column needed) and to the
   entry `dimensionValues` validators in `data/validators.ts`.
2. Extend the matcher in `cpqPricingService`; keep it pure (no writes).
3. Add cases to `services/__tests__/cpqPricingService.test.ts`.
4. If you add a real column: hand-write the migration (see
   [`../packaging/SKILL.md`](../packaging/SKILL.md)).
5. Document it in `manuals/xd-186-pricing-tables.md`.

### Add a new price rule type

1. Extend the `ruleType` enum in `data/validators.ts` and the `switch` in
   `cpqPricingService.applyPriceRules`.
2. Return a `RuleAdjustment` so callers see why the price moved.
3. Add the option in `backend/cpq/price-rules/` and the AI tool description
   in `ai-tools/pricing-pack.ts`.
4. Update [`manuals/xd-188-price-rules.md`](../../../../manuals/xd-188-price-rules.md).

### Change the calculate-price response shape

Breaking change: major version changeset, `packages/cpq/MIGRATION.md`
entry, update `manuals/xd-187-calculate-price-api.md` and the AI tool, and
a route test.

## Required detail pages

| Entity | List | Detail |
|---|---|---|
| `CpqPricingTable` | `backend/cpq/pricing/page.tsx` | `backend/cpq/pricing/[id]/page.tsx` (entries editor inline) |
| `CpqPriceRule` | `backend/cpq/price-rules/page.tsx` | `backend/cpq/price-rules/[id]/page.tsx` |
| `CpqProductCharge` | inline on offering detail | inline editor |

Previews of what a rule or table does use the calculate-price API (it
saves nothing); never re-implement the math in the UI.

## Tests

| Test file | Covers |
|---|---|
| `services/__tests__/cpqPricingService.test.ts` | `resolveProductCharges`, `calculateCharge` per pricing method (fixed, flat via table, per_unit, tiered), rules |
| `services/__tests__/cpqValidationService.test.ts` | offering / configuration validation, attribute options |
| `data/__tests__/charge-pricing.test.ts` | `normalizeChargePricing` |
| `data/__tests__/validators.test.ts` | Zod schemas, including pricing ones |
| `api/__tests__/*.test.ts` | route guards and error shapes |

Add new cases to these files; create a new file only for a new unit.

## Self-review checklist

- [ ] Pricing stays pure: reads only, no writes
- [ ] Rules evaluated in `sortOrder`; `RuleAdjustment` / `TierBreakdown` populated
- [ ] Money as decimal strings / numeric columns, never float columns;
      currency carried with the amount (CPQ never converts)
- [ ] Calculate-price output unchanged, or versioned per above
- [ ] Manuals `xd-186` / `xd-187` / `xd-188` / `xd-217` updated if behaviour changed
- [ ] Generic CPQ Definition of Done in [`../SKILL.md`](../SKILL.md)
