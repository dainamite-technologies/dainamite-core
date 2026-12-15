---
"@dainamite/cpq": patch
---

Saved views (Perspectives) of the CPQ lists keep their filters. The framework stores a view's filters only as an advanced-filter tree and drops the flat FilterBar values when it reads the view. `CpqListView` and the inventory subscriptions and assets tables now go through `CpqDataTable`, which saves the filters as that tree and maps it back when a view is picked, after a reload, and clears them for "No view". The filter form is unchanged; the active filters show as the framework's filter chips. A view whose tree the list cannot express (for example an OR) opens without filters and says so.
