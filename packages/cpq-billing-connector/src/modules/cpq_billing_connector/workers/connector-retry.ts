import type { QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { CONNECTOR_RETRY_QUEUE, handleConnectorRetryJob } from '../lib/connectorRetry'
import { CONNECTOR_EVENT_HANDLERS } from '../lib/connectorEventHandlers'

/**
 * Retries of the connector's CPQ event handlers (`lib/connectorRetry.ts`).
 *
 * The connector's persistent subscribers enqueue a job here (event name,
 * original payload, attempt) when applying a CPQ event to billing failed
 * inline, instead of throwing (a throw would re-run every persistent
 * subscriber of the event, workflow triggers included). The job re-runs the
 * same idempotent handler, picked by event name; on failure it re-enqueues
 * itself after 1, 5, 15 and 60 minutes, then logs an error naming the
 * subscription and the operator fix. A retry CPQ has since overtaken is
 * skipped with an error. It never throws, so nothing dead-letters.
 *
 * Runs under `mercato queue worker --all` (dev, `AUTO_SPAWN_WORKERS`) or,
 * with separate workers, `yarn mercato queue worker cpq-billing-connector-retry`.
 * Concurrency 1 keeps the retries of one subscription in queue order. Not
 * `schedulerSafe`: only the connector's subscribers enqueue here.
 */
export const metadata: WorkerMeta = {
  queue: CONNECTOR_RETRY_QUEUE,
  id: 'cpq_billing_connector:retry-event',
  concurrency: 1,
}

export default async function handle(job: QueuedJob): Promise<void> {
  // Builds its own request container inside the never-throw guard.
  await handleConnectorRetryJob(job.payload, CONNECTOR_EVENT_HANDLERS)
}
