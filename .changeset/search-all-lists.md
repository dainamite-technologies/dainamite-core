---
'@dainamite/billing': minor
'@dainamite/cpq': minor
---

Every list searches the columns it shows. New in CPQ: specifications, offerings (their charges too), price rules, pricing tables and wizards. New in billing: `search` on `GET /api/billing/usage` and `GET /api/billing/run-outcomes` (there with `billRunId` or `billAccountId`, otherwise 400), and a search box on the items, usage, statements, bill runs and balance transactions of an account and on the outcomes of a bill run. Text matches word by word, in any order and without regard to accents ("perez carlos" finds "Carlos Pérez"), now also on invoices, payments and all CPQ lists. "v2" finds a version. An amount is found as the list shows it: "33,796" finds 33,796.32 in a currency shown without cents. No migration.
