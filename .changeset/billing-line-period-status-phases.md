---
'@dainamite/billing': minor
---

Own billing period per line, dated line status and price phases (2026-11-26 specs).

- **Own billing period**: a recurring item can bill every N days / weeks / months / years counted from its start
  (`billingPeriodUnit` / `billingPeriodInterval`; null = follow the account cycle). In advance it is invoiced on the
  account bill date on or before each period start, in arrears on the first bill date after it ends; short periods on a
  longer account cycle are grouped into one invoice line (quantity × price per period).
- **Line status**: new `BillingItemStatusPeriod` (paused / suspended / grace, from-to, charge behaviour, reason) with
  undoable `billing.items.status_periods.*` commands, REST `/api/billing/items/status-periods` (+ `/bulk` for every line
  of an account). Paused days are not charged; a late pause credits the already-billed days ("Paused 10 Jan to 19 Jan").
  CPQ lines are read-only (the connector writes them with a system context).
- **Price phases**: new `BillingItemPhase` child records + `phasesEnabled` (free / fixed / % off / amount off; back to
  back from the start; ≤ 12). Lines split on the exact phase date; the phase name is printed on the line. Edits refuse to
  re-price invoiced days (`billing.item.phase_edit_billed`); change-price keeps remaining phases on their dates.
- Shared engine for the postpaid Bill Run and the prepaid period close; the `billed_to_date` watermark stays the only
  double-billing guard.
- Bulk status (`/bulk`) skips usage lines (`not_recurring`: usage is always billed) next to `read_only`, `overlap` and
  `ended`; every skipped line carries its `description`, so the UI and the AI tools name it.
- AI tools: `billing.list_item_status_periods`, `billing.get_item_schedule` (new read: one line's period, phases and
  statuses with labels), `billing.update_item_schedule`, `billing.set_item_status`, `billing.end_item_status`,
  `billing.set_account_lines_status`. Approval cards and results show names (line, account), translated labels, money
  with currency and localized dates, never ids or raw codes. `billing.update_item_schedule` refuses an unsupported billing
  period (past every 24 months / 5 years) or an invalid phase schedule before the approval card, with a readable reason.
- Unnamed phases get one fallback name everywhere (item screens, invoice lines, AI tools): "Free period" for a phase that
  charges nothing (free, a fixed price of 0 or 100% off), else "Phase N". Invoice lines print it in the invoice language,
  as "Internet: Free period · ...".
- Admin UI: API errors are translated (the client reads `err.code`; billed-through dates in the message); invoiced phase
  rows and an invoiced item's billing period are locked in the item form; switching phases on for an invoiced item starts
  with a read-only row that keeps the invoiced days at the regular price, so the first save is accepted; status periods
  can be edited (dates, charging, reason); status pills show the period, charging and reason as a tooltip; audit labels
  are translated; money and dates use the operator's locale (also the gross / net hint); counted texts ("every 3 months",
  "2 lata", "5 lat") use the locale's plural forms (`Intl.PluralRules`).
- Migration `Migration20261126000000_billing_item_period_status_phases`: run `yarn mercato db migrate` after upgrading.
