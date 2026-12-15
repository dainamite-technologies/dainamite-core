---
"@dainamite/billing": patch
---

Saved views (Perspectives) of the billing lists keep their filters. The framework stores a view's filters only as an advanced-filter tree and drops the flat FilterBar values when it reads the view, so a view such as "accounts in grace or lapsed" came back without filters. `BillingDataTable` now saves the list's filters as that tree and maps it back to the list's own query params when a view is picked, after a reload, and clears them for "No view" (accounts, items, runs, top-ups, transactions, statements, invoices, payments). The filter form is unchanged; the active filters show as the framework's filter chips. A view whose tree the list cannot express (for example an OR) opens without filters and says so.
