# Billing: own billing period per line, line status, price phases

Operator and integrator manual for three features of `@dainamite/billing`
(specs [line period and status](../.ai/specs/2026-11-26-billing-line-period-and-status.md),
Phases 1-2, and [price phases](../.ai/specs/2026-11-26-billing-price-phases-ramp-deals.md), Phase 1).
They work without CPQ. From CPQ, `@dainamite/cpq-billing-connector` (Phase 3) fills them in:
a charge's billing period becomes the item's own period, CPQ's phases become fixed month
phases, and CPQ pause / suspend / grace / resume / terminate become line status periods
and end dates. See the connector README → "Line period, price phases and line status".

## The account stays the invoice anchor

The account's bill cycle and cycle day decide **when invoices go out**. Everything
due on a bill date lands on one invoice with one due date. What each line charges,
and how often, is set on the line.

## The item form: Rate and Billing settings

Create and edit use the same form. Below the dates and description it has two sections:

| Section | Recurring item | One-time item | Usage item |
|---|---|---|---|
| **Rate** (with the **Net / Gross** switch) | Unit price per cycle, VAT rate, **Price changes over time (phases)** and its editor (with "Regular price from …") | Amount, VAT rate | Rate model, rates, UoM code, VAT rate |
| **Billing settings** | Charge timing, Prorate partial periods, Billing period | - | - |

The phases sit with the price, so you see the regular price next to the schedule that
changes it. On the item page the read-only **Price phases** card stays under the form.
This is a layout change only: the fields, validation and what is saved are unchanged.

Once the item is invoiced (**Billed through** is set), the form applies the same rules as the server, so it
does not offer a change the API would refuse:

- **Billing period** is locked, with the hint "Fixed after the first invoice" (end the item and add a new one).
- The phase editor shows "Billed through {date}". Phase rows whose every day is invoiced are read-only (no edit,
  move or remove). A change that would still re-price an invoiced day is stopped on Save with the billed-through
  date in the message (`phaseEditTouchesBilled`, the server's own rule). A server refusal keeps the form open with
  the operator's values.

## Own billing period per line

A recurring item has **Billing period: Same as account** (default) or **Every N
days / weeks / months / years**. Its price is per its own period.

- Periods count from the line's **start date**: no prorated stub. An annual plan
  started 10 Dec runs 10 Dec to 9 Dec.
- **In advance**: invoiced on the bill date on or before the period start. A line
  created after that bill date is picked up by the next run.
- **In arrears**: invoiced on the first bill date after the period ends.
- **Short periods on a long account cycle** (daily / weekly lines on a monthly
  account) are grouped into **one invoice line per item**: quantity = number of
  periods, unit price = price per period, the description carries the span
  ("Mobile weekly pack · 1 Dec to 28 Dec", 4 × 15,000).
- An **end date inside a period** prorates that period by days. Ending a line
  that was billed in advance credits the unused days, as before.

Example: account monthly on the 1st; Internet 79,900 / month (same as account);
Mobile 480,000 / year (every 1 year), starts 10 Dec 2026, in advance:

| Invoice | Lines |
|---|---|
| 1 Dec 2026 | Internet · Dec: 79,900 (Mobile created later) |
| 1 Jan 2027 | Internet · Jan: 79,900; Mobile · 10 Dec 2026 to 9 Dec 2027: 480,000 |
| 1 Feb to 1 Nov 2027 | Internet only |
| 1 Dec 2027 | Internet · Dec: 79,900; Mobile · 10 Dec 2027 to 9 Dec 2028: 480,000 |

## Line status

| Status | Meaning | Billing effect (default) |
|---|---|---|
| Paused | The customer stops for a while (end may be open) | **No recurring charge** for paused days (prorated). Option: keep charging. |
| Suspended | The provider cut the service | **Keeps charging**. Option "no charge" per suspension. |
| Grace period | Payment overdue, service on | Billed normally: a flag only. |
| Terminated | - | Set the line's end date (exists). |

- A status is a dated period (from, to). Periods on one line never overlap.
  **Resume** = set the end of the open period.
- A pause recorded **after** those days were billed in advance gives a **credit
  line** on the next invoice, with the reason (the operator's text, else
  "Paused 10 Jan to 19 Jan"). Example: Internet 79,900 / month in advance, paused
  10-19 Jan, recorded 9 Jan → the 1 Feb invoice has −25,774.19 (10/31 days) and
  February at 79,900.
- Shortening or removing a pause after billing re-charges the days that were left
  uncharged ("Pause shortened, … charged").
- **Bulk**: pause or suspend every recurring line of an account (e.g. non-payment).
  Usage lines, CPQ lines, lines with an overlapping status and lines ended before
  the start date are skipped and listed by name with the reason (one-time charges
  are left out).
- **Usage lines** never take a status: usage that arrives is billed.
- **Edit** (pencil on a status row) changes a period's dates, charging and reason;
  **Resume** sets the end of the open one; **Remove** deletes it.
- Pills: the Items tab and the item page show the status in force today and the
  next one that has not started yet ("Paused from 10 Jan"); the pill's tooltip
  shows the period, the charging and the reason ("1 Jan to 31 Jan, No charge.
  Reason: Travel").
- **CPQ lines** (items with a subscription) are read-only in billing: their
  status comes from the CPQ subscription (the connector writes it). The item page
  links to the subscription ("Open subscription") instead of showing its ids.
- Phases follow the calendar: a pause does **not** extend a trial or promotion.

## Price phases (trials, promotions, ramps)

Switch on **Price changes over time (phases)** on a recurring item and add up to
12 phases. Each phase has an optional **name** (printed on the invoice), a
**duration** (N days / weeks / months / years, or "until <date>") and a **price**:
*Free*, *Fixed price* (per billing period), *% off regular*, *Amount off regular*.

- Phases run **back to back from the bill start date**; durations are calendar
  units from each phase's start (31 Jan + 1 month ends 27 Feb). After the last
  phase the item's own (regular) price applies.
- A phase ending inside a billing period **splits the line on the exact date**,
  each part prorated by days. With proration off, the phase in force on the
  period's first day prices the whole period.
- Invoice line: "Internet 200 Mb: Promo 50% · 1 Jan to 31 Jan". A free phase
  prints a 0.00 line. An unnamed phase prints the same name the item screens show,
  "Free period" (a phase that charges nothing: free, a fixed price of 0 or 100% off)
  or "Phase N", in the invoice language (`invoice_language`). The AI tools use the
  same name. Consecutive pieces of one phase are merged into one line
  ("Free trial · 14 Nov to 13 Dec").
- **Only periods not yet invoiced can change.** A change that would re-price an
  invoiced day is refused (`billing.item.phase_edit_billed`): issue a credit memo.
  Invoiced rows are read-only in the editor.
- **Switching phases on for an invoiced item** starts with two rows: a read-only
  row at the regular price until the billed-through day (phases always run from the
  bill start, so the invoiced days keep their price), and an editable row from the
  next day. Save as is or replace the second row with the promotion.
- **Change price** on a phased item keeps the remaining phases on their original
  dates (the promotion does not restart).
- **Ending** an item drops the phases after the end.

| Deal | Regular price | Phases |
|---|---|---|
| First month free | 79,900 / month | Free, 1 month |
| 50% off for 3 months | 79,900 / month | 50% off, 3 months |
| Free month, then 50% for 2 months | 79,900 / month | Free, 1 month → 50% off, 2 months |
| Ramp 100 / 110 / 120 | 120 / year | Fixed 100, 1 year → Fixed 110, 1 year |

## API

- `POST /api/billing/items`, `PUT /api/billing/items`, `POST /api/billing/items/bulk`:
  `billingPeriodUnit` (`daily` | `weekly` | `monthly` | `annually` | null),
  `billingPeriodInterval` (≥ 1), `phasesEnabled`, `phases[]` (`name`, `durationUnit`
  + `durationCount` **or** `endDate`, `priceType`, `value`). On update `phases`
  replaces the schedule.
- `GET /api/billing/items` rows carry `billing_period_unit`, `billing_period_interval`,
  `phases_enabled` (+ camelCase aliases), `phases[]` (with computed `startDate` /
  `endDate`) and `statusPeriods[]`.
- `GET|POST|PUT|DELETE /api/billing/items/status-periods`: status periods
  (`billingItemId`, `status`, `fromDate`, `toDate`, `chargeBehavior`, `reason`).
  List rows carry `billing_item_description` (the line name).
- `POST /api/billing/items/status-periods/bulk`: every recurring line of an account.
  `created[]` and `skipped[]` carry `billingItemId` and `description`; skip reasons:
  `not_recurring` (usage), `read_only` (CPQ), `overlap`, `ended`.
- Refusals carry context for the message: `billing.item.phase_edit_billed` and
  `billing.item.billing_period_change_billed` add `billedToDate`;
  `billing.item.status_period_overlap` adds `overlapStatus`, `overlapFromDate`,
  `overlapToDate`. Clients read the code from the thrown error itself
  (`lib/apiErrors.ts`: `apiCallOrThrow` spreads the body onto the error).
- Commands (for integrations through the command bus): `billing.items.create |
  update | bulk_create | change_price`, `billing.items.status_periods.create |
  update | delete | bulk_create` (undoable).

AI tools: see [billing-ai-agent.md](billing-ai-agent.md).

## Engine notes (for developers)

`lib/servicePeriods.ts` `computeRecurringLines` is shared by the postpaid Bill Run
and the prepaid period close. It prices each line on the account grid or on the
item's own grid, splits at phase boundaries, leaves no-charge status days
uncharged, and corrects already-billed days (end credit, status credit,
status re-charge). `billed_to_date` remains the only double-billing guard; each
status period stores `applied_from` / `applied_to` (the days the engine already
left uncharged) so a late pause is credited once. Test and dry runs simulate the
same state in memory.
