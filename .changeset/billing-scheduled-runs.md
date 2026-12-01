---
'@dainamite/billing': minor
---

Opt-in scheduled Bill Run (xd-249): billing settings gain `scheduledRunEnabled` (default off) and `scheduledRunTime` (HH:MM, UTC); a daily real run with `triggeredBy: 'schedule'` runs through the same engine and tenant lock as a manual run. A scheduled run that cannot get the tenant lock re-queues itself every 15 minutes for up to 4 hours, then notifies users with `billing.run.trigger` (new notification type `billing.scheduled_run.skipped`). The stale-run reaper (every 15 minutes, now lock-checked) and the prepaid balance reconciliation (daily) are scheduled as one row per tenant. New migration `Migration20261201000000_billing_scheduled_runs`; run `yarn mercato billing schedule` once after upgrading to register the scheduler entries for existing organizations.
