# @dainamite/cpq-billing-connector: migration notes

Schema changes ship as MikroORM migrations under
`src/modules/cpq_billing_connector/migrations/`. After upgrading the package,
run:

```bash
yarn mercato db migrate
```

Release the connector together with `@dainamite/billing` and `@dainamite/cpq`
when their contracts change (see `packages/billing/MIGRATION.md`).

---

## Connector retry queue (2026-12-02)

**No migration.** No schema change.

**Action for deployments that run queue workers separately:** add a worker for
the new queue:

```bash
yarn mercato queue worker cpq-billing-connector-retry
```

`yarn mercato queue worker --all` (and the dev runtime with
`AUTO_SPAWN_WORKERS`) covers it already. Without a worker the retries wait in
the queue and run once one starts. The package now lists
`@open-mercato/queue` as a peer dependency (the app template already has it).

**Behaviour:**

- **The connector subscribers never throw.** A persistent subscriber that
  throws makes the events worker re-run every persistent subscriber of the CPQ
  event (the wildcard workflow trigger, business rules, webhooks), so a
  billing hiccup could start a workflow twice. Now a failure is queued on
  `cpq-billing-connector-retry` (worker `cpq_billing_connector:retry-event`,
  concurrency 1) and retried after 1, 5, 15 and 60 minutes. After the last
  attempt the worker logs an error naming the subscription (code and name) and
  what to fix by hand, and stops. Nothing dead-letters on the events queue for
  a connector failure any more.
- **Stale retries are skipped with an error.** A retry does not run once CPQ
  has moved on: an activation after the subscription was terminated, expired
  or superseded; an amendment or renewal after a newer ARC change from another
  order; a pause, suspension or grace that CPQ no longer holds on the items.
- **Events wait for the one they depend on.** An amendment or renewal that
  arrives while the subscription has no billing account yet, and a
  `superseded` event while CPQ shows the source merged and its items are not
  re-linked yet, are retried instead of being dropped or ending the items.
- **Activation reuses an account its failed run created** (in "new account"
  mode, when the failure came before the order setup recorded it) instead of
  creating a second one.

**Code that called a subscriber directly** (seeds, scripts): the default
export of `subscribers/cpq-subscription-*.ts` no longer throws; it queues a
retry. Call the handler instead, e.g.
`applySubscriptionActivated(container, payload)` from
`subscribers/cpq-subscription-activated`, which throws on failure.
