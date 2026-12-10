---
'@dainamite/cpq': minor
---

CPQ settings and the subscription status schedule as of a date (spec `.ai/specs/2026-12-10-cpq-dated-fulfillment-operations.md`, Phase 1, UC-C10).

New per-organization CPQ settings (`cpq_settings`, created with the defaults on first read): `allowFutureProcessingDates` (default off) and `statusScheduleTime` (`HH:MM` UTC, default `00:15`, the time of the existing daily status job). `GET /api/cpq/settings` (feature `cpq.settings.view`) and `PUT /api/cpq/settings` (feature `cpq.settings.manage`, both new and granted to admins); a new `statusScheduleTime` moves the organization's daily status job to that time (same schedule row, updated in place), and a scheduler refusal answers 422 `cpq.settings.schedule_rejected` with nothing saved. Settings page at `/backend/config/cpq`. AI tools `cpq.get_settings` and `cpq.update_settings` (approval card).

New `POST /api/cpq/inventory/status-schedule/run { asOfDate? }` (feature `cpq.inventory.manage`, AI tool `cpq.run_status_schedule` with approval card) runs the daily status job now as of a day (default today, UTC) and returns `{ asOfDate, subscriptions, items }`. The CLI gets `mercato cpq status-schedule --run --as-of YYYY-MM-DD`. A day after today is refused with 422 `cpq.status_schedule.future_not_allowed` unless `allowFutureProcessingDates` is on. The daily job, and `status-schedule` without `--as-of`, behave as before.

New migration `Migration20261210000000_cpq_settings` (additive). No other action needed: existing schedules keep `15 0 * * *` until an organization saves another time.
