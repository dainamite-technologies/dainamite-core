---
'@dainamite/billing': minor
---

Scheduled job follow-ups and the `billing.run.completed` event. Tenants and organizations created in the admin UI now get their billing maintenance rows (stale-run reaper, prepaid reconciliation) right away, from new persistent subscribers on `directory.tenant.created` and `directory.organization.created` (idempotent, an operator's enabled flag is kept). Every billing scheduler registration now clears the cached scheduled-jobs list pages that can show the row (CRUD API cache) and pushes the row to the query index, so the scheduled-jobs page no longer shows stale billing rows (workaround for `@open-mercato/scheduler` 0.9.0). `billing.run.completed`, declared but never emitted, now fires once per real Bill Run after the run commits, with `{ billRunId, tenantId, organizationId, status, mode, triggeredBy, asOfDate, parentRunId, summary }`; test and dry runs do not emit it. No migration.
