---
"@dainamite/billing": patch
---

Walix iteration 2 UI findings:

- Balance tab for a role without `billing.credit.view` or `billing.settings.view`: credit-status, the settings read (online top-up capability) and the funding reads are no longer called when the shell's granted features say the role lacks them, so no "Access denied" toast and no uncaught `ForbiddenError`; only the dependent part is hidden. Without a feature list the read goes out with `x-om-forbidden-redirect: 0` and a 403 hides it quietly. The Top up and Adjust buttons show only for a role that may use them. The same quiet settings read (`useOptionalBillingSettings`) now backs the VAT category hints on the item page, item form and draft invoice page.
- Billing lists (accounts, items, runs, top-ups, transactions, statements, invoices, payments) ignore stale responses: the last request issued wins, so a saved Perspective filter (e.g. "Needs attention") can no longer be overwritten by the earlier unfiltered answer.
- Money on billing screens goes through one formatter in the UI language: the accounts list (Balance due, Overdue, Shortfall) no longer prints `91281.00 COP`, the invoice page no longer forces `en-US`, and the shared `formatMoney` callers pass the locale. Statement periods on the account's Statements tab use the billing date format instead of raw ISO days.
- Funding state "lapsed" reads "Sin servicio" (es), "Przerwane" (pl) and "Unterbrochen" (de), no longer the word used for overdue invoices or expired top-ups.
- Days on billing screens use the billing date format in the UI language instead of raw ISO days: the invoice page header (bill period, issued, due), the payment page and payments list (received), the allocate payment dialog (due), the Bill Run page (as-of date, cycle bill dates and service periods), the account's Bill Runs tab and the statement breakdown (service period).
- The item page reads the account's funding (unfunded windows) only for a prepaid account, so a postpaid account no longer gets a 409 `billing.reservation.not_prepaid` from `GET /api/billing/accounts/<id>/funding`.
- Account Bill runs tab shows bill dates in the UI language; bill run cycles format Net total and Charged to balance; the statement links its bill run by name instead of the run UUID; line type tags (invoice, statement, items list) are translated.
