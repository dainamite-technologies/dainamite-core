---
'@dainamite/cpq': patch
---

Data clean-up migration `Migration20261202120000_cpq_orphaned_rows_cleanup`: soft-deletes the rows that deletes before 2026-12-02 left live behind a deleted parent, the same rows the delete takes along today. Bundle components whose child offering is deleted; assets of a deleted subscription, assets without a subscription on a live item of one, and the live items of a deleted subscription. Each row gets its parent's `deleted_at`, only within the parent's organization and tenant; an asset an ARC merge moved to another subscription and assets with no `subscription_id` of their own on an item deleted on its own are left alone (an asset whose own subscription is deleted is taken whatever its item). Idempotent and irreversible (`down()` is a no-op). Run `yarn mercato db migrate`; no schema or API change.
