# Lessons: Billing and connector (`@dainamite/billing`, `@dainamite/cpq-billing-connector`)

Format and rules: [README.md](README.md). Newest first.

- **Prepaid statements bucket the ledger by `created_at`, but period-close charges are stamped at run time.** (2026-11-18, #138)
  A catch-up or future-dated run creates charges long after (or before) their bill date. Attribute charges by `metadata.bill_date`, never by `created_at`, when computing a balance at a bill date (`sumLedgerBefore` in `prepaidPeriodClose.ts`).
