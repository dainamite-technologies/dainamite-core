"use client"
import * as React from 'react'
import { useParams } from 'next/navigation'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { FormHeader } from '@open-mercato/ui/backend/forms'
import { DetailHeaderActions } from '../../../../../components/DetailHeaderActions'
import { BILLING_PAYMENT_IMPORT_HEADER_ACTIONS } from '../../../../../lib/detailHeaderActions'
import { ErrorMessage, LoadingMessage, RecordNotFoundState } from '@open-mercato/ui/backend/detail'
import { apiCallOrThrow, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { Button } from '@open-mercato/ui/primitives/button'
import { normalizeCrudServerError } from '@open-mercato/ui/backend/utils/serverErrors'
import { Stat, StatCard } from '../../../../../components/DetailFields'
import { PaymentsTable } from '../../../../../components/PaymentsTable'

/**
 * One CSV upload batch (Spec C, C-D4): status, counts per outcome, row errors
 * and its payments. The batch is processed in the background (perf spec
 * 2026-12-08, Phase 3b); the page reloads on the import's completion event or
 * its progress job's terminal event (no polling), and the live progress shows
 * in the shared top bar. A failed batch whose file is still stored can be
 * queued again ("Retry import"); the file of a failed batch is cleared after
 * 30 days.
 */

type ImportStatus = 'queued' | 'processing' | 'completed' | 'failed'

type ImportRecord = {
  id: string
  file_name: string
  row_count: number
  status: ImportStatus
  error_message: string | null
  progress_job_id: string | null
  counts: Record<string, number> | null
  errors: Array<{ row: number; message: string }> | null
  file_stored: boolean
  created_at: string
}

export default function PaymentImportPage(props: { params?: { id?: string } }) {
  const t = useT()
  // OM serves backend pages through a catch-all route — the dynamic `[id]`
  // segment arrives as a page prop; `useParams()` is only the fallback.
  const urlParams = useParams<{ id: string }>()
  const id = props.params?.id ?? urlParams?.id
  const [record, setRecord] = React.useState<ImportRecord | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [notFound, setNotFound] = React.useState(false)

  const [reloadKey, setReloadKey] = React.useState(0)
  const [retrying, setRetrying] = React.useState(false)
  const { confirm, ConfirmDialogElement } = useConfirmDialog()

  const handleRetry = React.useCallback(async () => {
    if (!id) return
    const ok = await confirm({
      title: t('billing.payments.import.retry.confirm', 'Retry this import?'),
      text: t(
        'billing.payments.import.retry.text',
        'The stored file is processed again in the background. Rows already imported are kept and not counted twice.',
      ),
      confirmText: t('billing.payments.import.retry.action', 'Retry import'),
    })
    if (!ok) return
    setRetrying(true)
    try {
      await apiCallOrThrow(`/api/billing/payment-imports/${encodeURIComponent(id)}/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      flash(t('billing.payments.import.retry.queued', 'The import is queued again'), 'success')
    } catch (err) {
      flash(normalizeCrudServerError(err).message || t('billing.payments.import.retry.failed', 'Could not retry the import'), 'error')
    } finally {
      setRetrying(false)
      setReloadKey((k) => k + 1)
    }
  }, [confirm, id, t])

  React.useEffect(() => {
    if (!id) return
    readApiResultOrThrow<{ import: ImportRecord }>(`/api/billing/payment-imports/${encodeURIComponent(id)}`)
      .then((result) => setRecord(result.import))
      .catch((err) => {
        const normalized = normalizeCrudServerError(err)
        if ((err as { status?: number })?.status === 404) setNotFound(true)
        else setError(normalized.message || t('billing.payments.import.load_error', 'Could not load the import'))
      })
  }, [id, t, reloadKey])

  const progressJobId = record?.progress_job_id ?? null
  const finished = record?.status === 'completed' || record?.status === 'failed'
  useAppEvent(
    'billing.payment_import.completed',
    (event) => {
      if ((event.payload as { importId?: string } | undefined)?.importId === id) setReloadKey((k) => k + 1)
    },
    [id],
  )
  useAppEvent(
    'progress.job.*',
    (event) => {
      // Lifecycle only (started / completed / failed): progress ticks show in the top bar.
      if (finished || !progressJobId || event.id === 'progress.job.updated') return
      const payload = event.payload as { jobId?: string; id?: string } | undefined
      if (payload?.jobId === progressJobId || payload?.id === progressJobId) setReloadKey((k) => k + 1)
    },
    [finished, progressJobId],
  )
  const reloadImport = React.useCallback(() => setReloadKey((k) => k + 1), [])

  if (notFound) {
    return (
      <Page>
        <PageBody>
          <RecordNotFoundState label={t('billing.payments.import.not_found', 'Import not found')} backHref="/backend/billing/payments" backLabel={t('billing.payments.title', 'Payments')} />
        </PageBody>
      </Page>
    )
  }
  if (error) {
    return (
      <Page>
        <PageBody>
          <ErrorMessage label={error} />
        </PageBody>
      </Page>
    )
  }
  if (!record || !id) {
    return (
      <Page>
        <PageBody>
          <LoadingMessage label={t('billing.payments.import.loading', 'Loading import…')} />
        </PageBody>
      </Page>
    )
  }
  const counts = record.counts ?? {}
  const statusLabel: Record<ImportStatus, string> = {
    queued: t('billing.payments.import.status.queued', 'Queued'),
    processing: t('billing.payments.import.status.processing', 'Processing'),
    completed: t('billing.payments.import.status.completed', 'Completed'),
    failed: t('billing.payments.import.status.failed', 'Failed'),
  }
  return (
    <Page>
      <FormHeader
        mode="detail"
        backHref="/backend/billing/payments"
        entityTypeLabel={t('billing.payments.import.detail_title', 'Payment import')}
        title={record.file_name}
        actionsContent={
          <DetailHeaderActions
            spotId={BILLING_PAYMENT_IMPORT_HEADER_ACTIONS.spotId}
            context={{ recordId: id, record, reload: reloadImport }}
            actions={[]}
          />
        }
      />
      <PageBody>
        <div className="space-y-6">
          {record.status !== 'completed' ? (
            <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border bg-card p-4 text-sm">
              <div>
                <div className="font-semibold">
                  {t('billing.payments.import.status.label', 'Status')}: {statusLabel[record.status] ?? record.status}
                </div>
                <div className="text-muted-foreground">
                  {record.status === 'failed'
                    ? record.error_message ?? t('billing.payments.import.failed', 'Import failed')
                    : t(
                        'billing.payments.import.in_progress',
                        'Payments are being matched and allocated in the background. This page updates when the import finishes.',
                      )}
                </div>
                {record.status === 'failed' && !record.file_stored ? (
                  <div className="text-muted-foreground">
                    {t('billing.payments.import.retry.file_purged', 'The file is no longer stored. Upload it again to import the remaining rows.')}
                  </div>
                ) : null}
              </div>
              {record.status === 'failed' && record.file_stored ? (
                <Button type="button" variant="outline" size="sm" disabled={retrying} onClick={() => void handleRetry()}>
                  {t('billing.payments.import.retry.action', 'Retry import')}
                </Button>
              ) : null}
            </div>
          ) : null}
          <StatCard>
            <Stat label={t('billing.payments.import.counts.allocated', 'Allocated')} value={counts.allocated ?? 0} />
            <Stat label={t('billing.payments.import.counts.partially_allocated', 'Partially allocated')} value={counts.partially_allocated ?? 0} />
            <Stat label={t('billing.payments.import.counts.matched', 'Matched (credit)')} value={counts.matched ?? 0} />
            <Stat label={t('billing.payments.import.counts.unmatched', 'Unmatched')} value={counts.unmatched ?? 0} />
            <Stat label={t('billing.payments.import.counts.duplicate', 'Duplicates')} value={counts.duplicate ?? 0} />
            <Stat label={t('billing.payments.import.counts.rejected', 'Rejected rows')} value={counts.rejected ?? 0} />
          </StatCard>
          {(record.errors ?? []).length > 0 ? (
            <div className="rounded-lg border bg-card p-4 text-sm">
              <h2 className="mb-2 font-semibold">{t('billing.payments.import.errors', 'Rejected rows')}</h2>
              {(record.errors ?? []).map((row) => (
                <div key={`${row.row}-${row.message}`} className="text-muted-foreground">
                  {t('billing.payments.import.line', 'Line')} {row.row}: {row.message}
                </div>
              ))}
            </div>
          ) : null}
          <PaymentsTable title={t('billing.payments.title', 'Payments')} tableId="billing-payment-import-payments" importId={id} />
        </div>
      </PageBody>
      {ConfirmDialogElement}
    </Page>
  )
}
