"use client"
import * as React from 'react'
import Link from 'next/link'
import { useParams, useRouter } from 'next/navigation'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import { formatBillingDateTime, formatBillingDay } from '../../../../lib/displayDate'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { FormHeader } from '@open-mercato/ui/backend/forms'
import { DetailHeaderActions } from '../../../../components/DetailHeaderActions'
import { BILLING_BILL_RUN_HEADER_ACTIONS } from '../../../../lib/detailHeaderActions'
import { BillingDataTable as DataTable } from '../../../../components/BillingDataTable'
import { useLatestRequest } from '../../../../components/useLatestRequest'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { Button } from '@open-mercato/ui/primitives/button'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import {
  apiCallOrThrow,
  readApiResultOrThrow,
} from '@open-mercato/ui/backend/utils/apiCall'
import { normalizeCrudServerError } from '@open-mercato/ui/backend/utils/serverErrors'
import { billRunName } from '../../../../lib/billRunLabel'
import { describeRunWarnings } from '../../../../lib/runWarnings'
import { billRunOutcomeStatusLabel, billRunStatusLabel } from '../../../../lib/runStatusLabel'
import { RunCyclesSection, type RunCycle } from '../../../../components/RunCyclesSection'
import { TestRunActions, billRunMode } from '../../../../components/TestRunActions'
import { PostRunDraftsButton } from '../../../../components/PostRunDraftsButton'
import {
  DetailCard,
  DetailField,
  Stat,
  StatCard,
} from '../../../../components/DetailFields'

/**
 * Bill Run detail — header card + outcomes list.
 *
 * The "Retry failed accounts" button is enabled only when the run
 * has at least one failed outcome. It POSTs the
 * `billing.runs.retry_failed` endpoint, which creates a new run
 * scoped to those accounts (the new run shows up in the list at
 * `/backend/billing/runs`).
 */

// API list rows are snake_case (see `api/runs/route.ts` +
// `api/run-outcomes/route.ts` `fields`).
type BillRun = {
  id: string
  triggered_by: 'schedule' | 'manual'
  parent_run_id: string | null
  dry_run: boolean
  test_mode: boolean
  as_of_date: string
  started_at: string | null
  finished_at: string | null
  status: 'running' | 'completed' | 'partial_failure' | 'failed'
  summary: {
    accounts_processed?: number
    drafts_created?: number
    cycles_processed?: number
    drafts_skipped_existing?: number
    accounts_failed?: number
    accounts_with_warnings?: number
    usage_records_rated?: number
    // Chunked commits (perf spec 2026-12-08): accounts done so far, and the
    // reason when the run stopped on an error (status `failed`).
    progress?: { done?: number; total?: number }
    error?: string
  } | null
  organization_id: string
  tenant_id: string
  created_at: string
  updated_at: string
}

type BillRunOutcome = {
  id: string
  bill_run_id: string
  bill_account_id: string
  bill_account_name: string | null
  status: 'success' | 'success_with_warnings' | 'skipped_existing_draft' | 'failed'
  error_message: string | null
  warnings: Record<string, unknown> | null
  /** Descriptions of the items the warnings name, by id. */
  item_names?: Record<string, string> | null
  draft_invoice_id: string | null
  invoice_number: string | null
  cycles: RunCycle[] | null
  created_at: string
}

type ListResponse<T> = {
  items: T[]
  total: number
  totalPages: number
}

/** How often a `running` run is re-read on its page. */
const RUNNING_POLL_MS = 5_000

function runStatusVariant(
  status: BillRun['status'],
): 'default' | 'success' | 'warning' | 'error' {
  switch (status) {
    case 'completed':
      return 'success'
    case 'partial_failure':
      return 'warning'
    case 'failed':
      return 'error'
    default:
      return 'default'
  }
}

function outcomeStatusVariant(
  status: BillRunOutcome['status'],
): 'default' | 'success' | 'warning' | 'error' {
  switch (status) {
    case 'success':
      return 'success'
    case 'success_with_warnings':
      return 'warning'
    case 'failed':
      return 'error'
    case 'skipped_existing_draft':
    default:
      return 'default'
  }
}

export default function BillRunDetailPage(props: { params?: { id?: string } }) {
  const t = useT()
  const locale = useLocale()
  // OM serves backend pages through a catch-all route — the dynamic
  // `[id]` segment arrives as a page prop; `useParams()` is the fallback.
  const urlParams = useParams<{ id: string }>()
  const runId = (props.params?.id ?? urlParams?.id ?? '') as string

  const [run, setRun] = React.useState<BillRun | null>(null)
  const [runError, setRunError] = React.useState<string | null>(null)
  const [outcomes, setOutcomes] = React.useState<BillRunOutcome[]>([])
  const [outcomesPage, setOutcomesPage] = React.useState(1)
  const [outcomesTotal, setOutcomesTotal] = React.useState(0)
  const [outcomesTotalPages, setOutcomesTotalPages] = React.useState(1)
  const [outcomesLoading, setOutcomesLoading] = React.useState(true)
  const [outcomesSearch, setOutcomesSearch] = React.useState('')
  const outcomeRequests = useLatestRequest()
  const outcomesInFlight = React.useRef(false)
  const [retrying, setRetrying] = React.useState(false)

  const loadRun = React.useCallback(async () => {
    if (!runId) return
    setRunError(null)
    try {
      const result = await readApiResultOrThrow<ListResponse<BillRun>>(
        `/api/billing/runs?id=${runId}&pageSize=1`,
      )
      const found = result.items?.[0]
      if (!found) {
        setRunError(t('billing.runs.detail.error.not_found', 'Run not found'))
        setRun(null)
        return
      }
      setRun(found)
    } catch (err) {
      const { message } = normalizeCrudServerError(err)
      setRunError(message || t('billing.runs.detail.error.load', 'Failed to load run'))
    }
  }, [runId, t])

  // `quiet`: a background refresh (polling) keeps the table on screen instead of flashing the loading state.
  const loadOutcomes = React.useCallback(async (options?: { quiet?: boolean }) => {
    if (!runId) return
    // The next poll refreshes: a newer request would abort a slow search again and again.
    if (options?.quiet && outcomesInFlight.current) return
    const request = outcomeRequests.begin()
    outcomesInFlight.current = true
    if (!options?.quiet) setOutcomesLoading(true)
    try {
      const params = new URLSearchParams({
        billRunId: runId,
        page: String(outcomesPage),
        pageSize: '50',
      })
      if (outcomesSearch.trim()) params.set('search', outcomesSearch.trim())
      const result = await readApiResultOrThrow<ListResponse<BillRunOutcome>>(
        `/api/billing/run-outcomes?${params.toString()}`,
        { signal: request.signal },
      )
      if (!request.isCurrent()) return
      setOutcomes(result.items ?? [])
      setOutcomesTotal(result.total ?? 0)
      setOutcomesTotalPages(result.totalPages ?? 1)
    } catch (err) {
      // A superseded (aborted) request is not an error.
      if (request.isCurrent()) throw err
    } finally {
      if (request.isCurrent()) {
        outcomesInFlight.current = false
        setOutcomesLoading(false)
      }
    }
  }, [outcomeRequests, outcomesPage, outcomesSearch, runId])

  React.useEffect(() => {
    void loadRun()
  }, [loadRun])
  // A running run commits per chunk. Only a finished REAL run emits
  // `billing.run.completed`; test, dry and failed runs emit nothing, so while
  // the run is `running` the page re-reads it every few seconds (progress and
  // outcomes so far) and stops once it has finished.
  const isRunning = run?.status === 'running'
  React.useEffect(() => {
    if (!isRunning) return
    const timer = setInterval(() => {
      void loadRun()
      void loadOutcomes({ quiet: true })
    }, RUNNING_POLL_MS)
    return () => clearInterval(timer)
  }, [isRunning, loadRun, loadOutcomes])
  // The last poll can miss the final outcomes (skipped during a search, or read before the run ended).
  const wasRunning = React.useRef(false)
  React.useEffect(() => {
    if (wasRunning.current && !isRunning) void loadOutcomes()
    wasRunning.current = isRunning
  }, [isRunning, loadOutcomes])
  useAppEvent(
    'billing.run.completed',
    (event) => {
      if ((event.payload as { billRunId?: string } | undefined)?.billRunId !== runId) return
      void loadRun()
      void loadOutcomes()
    },
    [runId, loadRun, loadOutcomes],
  )
  React.useEffect(() => {
    void loadOutcomes()
  }, [loadOutcomes])

  const router = useRouter()
  const failedCount = run?.summary?.accounts_failed ?? 0

  const handleRetryFailed = React.useCallback(async () => {
    if (!run || failedCount === 0) return
    setRetrying(true)
    try {
      const call = await apiCallOrThrow<{ billRunId: string; outcomesCount: number }>(
        '/api/billing/runs/retry-failed',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ billRunId: run.id }),
        },
      )
      const outcomesCount = call.result?.outcomesCount ?? 0
      flash(
        t('billing.runs.retry.success', 'Retry run created') +
          ` (${outcomesCount} accounts)`,
        'success',
      )
      // Refresh — the new run shows up in the list view; the current
      // run's outcomes are immutable so no reload of `loadOutcomes`
      // needed, but loadRun is cheap.
      void loadRun()
    } catch (err) {
      const { message } = normalizeCrudServerError(err)
      flash(message || t('billing.runs.retry.error', 'Retry failed'), 'error')
    } finally {
      setRetrying(false)
    }
  }, [failedCount, loadRun, run, t])

  const outcomeColumns = React.useMemo<ColumnDef<BillRunOutcome>[]>(
    () => [
      {
        accessorKey: 'bill_account_id',
        header: t('billing.runs.outcomes.columns.account', 'Account'),
        cell: ({ row }) => (
          <Link
            href={`/backend/billing/accounts/${row.original.bill_account_id}`}
            className="text-sm text-primary hover:underline"
          >
            {row.original.bill_account_name ?? row.original.bill_account_id}
          </Link>
        ),
      },
      {
        accessorKey: 'status',
        header: t('billing.runs.outcomes.columns.status', 'Status'),
        cell: ({ row }) => (
          <Tag variant={outcomeStatusVariant(row.original.status)}>
            {billRunOutcomeStatusLabel(row.original.status, t)}
          </Tag>
        ),
      },
      {
        accessorKey: 'draft_invoice_id',
        header: t('billing.runs.outcomes.columns.invoice', 'Invoice'),
        cell: ({ row }) =>
          row.original.draft_invoice_id ? (
            <Link
              href={`/backend/billing/invoices/${row.original.draft_invoice_id}`}
              className="text-sm text-primary hover:underline"
            >
              {row.original.invoice_number ?? row.original.draft_invoice_id}
            </Link>
          ) : (
            '—'
          ),
      },
      {
        accessorKey: 'error_message',
        header: t('billing.runs.outcomes.columns.error', 'Error'),
        cell: ({ row }) => row.original.error_message ?? '—',
      },
      {
        accessorKey: 'warnings',
        header: t('billing.runs.outcomes.columns.warnings', 'Warnings'),
        cell: ({ row }) => {
          // Skipped items get their own table below; the rest as readable lines.
          const lines = describeRunWarnings(row.original.warnings, row.original.item_names, t, locale)
          if (lines.length === 0) return '—'
          return (
            <ul className="space-y-0.5 text-xs">
              {lines.map((line, index) => (
                <li key={index}>{line}</li>
              ))}
            </ul>
          )
        },
      },
    ],
    [t, locale],
  )

  if (runError) {
    return (
      <Page>
        <PageHeader title={t('billing.runs.detail.title', 'Bill Run')} />
        <PageBody>
          <ErrorMessage label={runError} />
        </PageBody>
      </Page>
    )
  }

  if (!run) {
    return (
      <Page>
        <PageHeader title={t('billing.runs.detail.title', 'Bill Run')} />
        <PageBody>
          <LoadingMessage label={t('billing.runs.detail.loading', 'Loading run…')} />
        </PageBody>
      </Page>
    )
  }

  return (
    <Page>
      <FormHeader
        mode="detail"
        backHref="/backend/billing/runs"
        entityTypeLabel={t('billing.runs.detail.title', 'Bill Run')}
        title={billRunName(run.as_of_date)}
        statusBadge={
          <Tag variant={runStatusVariant(run.status)}>{billRunStatusLabel(run.status, t)}</Tag>
        }
        actionsContent={
          <DetailHeaderActions
            spotId={BILLING_BILL_RUN_HEADER_ACTIONS.spotId}
            context={{ recordId: runId, record: run, reload: loadRun }}
            actions={[
              {
                id: 'retry-failed',
                priority: BILLING_BILL_RUN_HEADER_ACTIONS.priorities.retryFailed,
                node: failedCount > 0 ? (
                  <Button disabled={retrying} onClick={handleRetryFailed}>
                    {retrying
                      ? t('billing.runs.retry.in_progress', 'Retrying…')
                      : t('billing.runs.retry.action', 'Retry failed accounts')}
                    {` (${failedCount})`}
                  </Button>
                ) : null,
              },
              {
                id: 'post-drafts',
                priority: BILLING_BILL_RUN_HEADER_ACTIONS.priorities.postDrafts,
                node: run.status !== 'running' && billRunMode(run) === 'real' ? (
                  <PostRunDraftsButton
                    runId={run.id}
                    onPosted={() => {
                      void loadRun()
                      void loadOutcomes()
                    }}
                  />
                ) : null,
              },
              {
                id: 'test-run-cleanup',
                priority: BILLING_BILL_RUN_HEADER_ACTIONS.priorities.testRunCleanup,
                node: run.status !== 'running' ? (
                  <TestRunActions
                    runId={run.id}
                    mode={billRunMode(run)}
                    draftsCount={run.summary?.drafts_created}
                    onWiped={() => {
                      void loadRun()
                      void loadOutcomes()
                    }}
                    onDeleted={() => router.push('/backend/billing/runs')}
                  />
                ) : null,
              },
            ]}
          />
        }
      />
      <PageBody>
        <div className="space-y-6">
          <DetailCard>
            <DetailField label={t('billing.runs.detail.field.run_id', 'Run ID')}>
              <span className="font-mono text-xs">{run.id}</span>
            </DetailField>
            <DetailField label={t('billing.runs.detail.field.triggered_by', 'Trigger')}>
              {run.triggered_by === 'schedule'
                ? t('billing.runs.trigger.schedule', 'Schedule')
                : t('billing.runs.trigger.manual', 'Manual')}
            </DetailField>
            <DetailField label={t('billing.runs.detail.field.mode', 'Mode')}>
              <div className="flex flex-wrap gap-1">
                {run.dry_run ? (
                  <Tag variant="warning">{t('billing.runs.mode.dry_run', 'Dry-run')}</Tag>
                ) : run.test_mode ? (
                  <Tag variant="warning">{t('billing.runs.mode.test', 'Test')}</Tag>
                ) : (
                  <Tag variant="default">{t('billing.runs.mode.real', 'Real')}</Tag>
                )}
              </div>
            </DetailField>
            <DetailField label={t('billing.runs.detail.field.as_of_date', 'As-of date')}>
              {formatBillingDay(run.as_of_date, locale)}
            </DetailField>
            <DetailField label={t('billing.runs.detail.field.started_at', 'Started')}>
              {formatBillingDateTime(run.started_at, locale)}
            </DetailField>
            <DetailField label={t('billing.runs.detail.field.finished_at', 'Finished')}>
              {formatBillingDateTime(run.finished_at, locale)}
            </DetailField>
            {run.parent_run_id ? (
              <DetailField label={t('billing.runs.detail.field.parent_run', 'Parent run')}>
                <span className="font-mono text-xs">{run.parent_run_id}</span>
              </DetailField>
            ) : null}
          </DetailCard>

          {run.status === 'running' ? (
            <div className="flex items-center justify-between gap-3 rounded-lg border bg-card p-4 text-sm">
              <span>
                {t('billing.runs.detail.progress', 'Processing accounts: {done} of {total}', {
                  done: run.summary?.progress?.done ?? 0,
                  total: run.summary?.progress?.total ?? run.summary?.accounts_processed ?? 0,
                })}
              </span>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  void loadRun()
                  void loadOutcomes()
                }}
              >
                {t('billing.runs.detail.refresh', 'Refresh')}
              </Button>
            </div>
          ) : null}
          {run.status === 'failed' && run.summary?.error ? (
            <ErrorMessage label={t('billing.runs.detail.failed_reason', 'The run stopped: {error}', { error: run.summary.error })} />
          ) : null}

          {run.summary ? (
            <StatCard title={t('billing.runs.summary.title', 'Summary')}>
              <Stat
                label={t('billing.runs.summary.accounts', 'Accounts')}
                value={run.summary.accounts_processed ?? 0}
              />
              <Stat
                label={t('billing.runs.summary.drafts', 'Drafts')}
                value={run.summary.drafts_created ?? 0}
              />
              <Stat
                label={t('billing.runs.summary.cycles', 'Cycles')}
                value={run.summary.cycles_processed ?? 0}
              />
              <Stat
                label={t('billing.runs.summary.skipped', 'Skipped')}
                value={run.summary.drafts_skipped_existing ?? 0}
              />
              <Stat
                label={t('billing.runs.summary.warnings', 'Warnings')}
                value={run.summary.accounts_with_warnings ?? 0}
              />
              <Stat
                label={t('billing.runs.summary.failed', 'Failed')}
                value={run.summary.accounts_failed ?? 0}
              />
              <Stat
                label={t('billing.runs.summary.usage', 'Usage rated')}
                value={run.summary.usage_records_rated ?? 0}
              />
            </StatCard>
          ) : null}

          <div>
            <DataTable
              title={t('billing.runs.outcomes.title', 'Per-account outcomes')}
              columns={outcomeColumns}
              data={outcomes}
              isLoading={outcomesLoading}
              searchValue={outcomesSearch}
              onSearchChange={(value) => {
                setOutcomesPage(1)
                setOutcomesSearch(value)
              }}
              pagination={{
                page: outcomesPage,
                pageSize: 50,
                total: outcomesTotal,
                totalPages: outcomesTotalPages,
                onPageChange: setOutcomesPage,
              }}
            />
          </div>

          <RunCyclesSection outcomes={outcomes} />
        </div>
      </PageBody>
    </Page>
  )
}
