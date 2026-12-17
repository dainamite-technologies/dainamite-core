"use client"
import * as React from 'react'
import { useRouter } from 'next/navigation'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Kbd, KbdShortcut } from '@open-mercato/ui/primitives/kbd'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'

/**
 * Bank CSV upload (Spec C). Posts the file to `/api/billing/payments/import`.
 * The server checks and stores the file and processes it in the background
 * (perf spec 2026-12-08, Phase 3b): the dialog confirms the queued batch and
 * links to its page; the progress shows in the shared top bar.
 * Cmd/Ctrl+Enter uploads (then opens the import), Escape closes.
 */

export type QueuedImport = {
  importId: string
  progressJobId: string | null
  fileName: string
  rowCount: number
  status: string
}

export function PaymentUploadDialog({
  open,
  onClose,
  onImported,
}: {
  open: boolean
  onClose: () => void
  onImported?: (queued: QueuedImport) => void
}) {
  const t = useT()
  const router = useRouter()
  const [file, setFile] = React.useState<File | null>(null)
  const [uploading, setUploading] = React.useState(false)
  const [summary, setSummary] = React.useState<QueuedImport | null>(null)

  React.useEffect(() => {
    if (open) {
      setFile(null)
      setSummary(null)
    }
  }, [open])

  const openImport = React.useCallback(() => {
    if (!summary) return
    onClose()
    router.push(`/backend/billing/payments/imports/${encodeURIComponent(summary.importId)}`)
  }, [onClose, router, summary])

  const upload = React.useCallback(async () => {
    if (!file || uploading) return
    setUploading(true)
    try {
      const form = new FormData()
      form.set('file', file)
      const call = await apiCall<QueuedImport & { error?: string }>('/api/billing/payments/import', { method: 'POST', body: form })
      if (!call.ok || !call.result?.importId) {
        flash(call.result?.error ?? t('billing.payments.import.failed', 'Import failed'), 'error')
        return
      }
      setSummary(call.result)
      onImported?.(call.result)
    } finally {
      setUploading(false)
    }
  }, [file, onImported, t, uploading])

  return (
    <Dialog open={open} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <DialogContent
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            if (!summary) void upload()
            else openImport()
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('billing.payments.import.title', 'Upload bank payments')}</DialogTitle>
          <DialogDescription>
            {t(
              'billing.payments.import.help',
              'CSV with the header date,amount,currency,reference,payer_name,payer_account. Payments are matched by the invoice number in the reference.',
            )}
          </DialogDescription>
        </DialogHeader>
        {summary ? (
          <div className="flex flex-col gap-3 text-sm">
            <div className="text-muted-foreground">
              {summary.fileName} · {t('billing.payments.import.rows', 'rows')}: {summary.rowCount}
            </div>
            <div className="rounded-md border px-3 py-2">
              {t(
                'billing.payments.import.queued',
                'The file is queued. Payments are matched and allocated in the background; the progress shows in the top bar.',
              )}
            </div>
          </div>
        ) : (
          <Input type="file" accept=".csv,text/csv" onChange={(event) => setFile(event.currentTarget.files?.[0] ?? null)} />
        )}
        <DialogFooter>
          <div className="flex w-full items-center justify-between gap-3">
            <span className="text-xs text-muted-foreground">
              <KbdShortcut keys={['Ctrl/⌘', 'Enter']} /> · <Kbd>Esc</Kbd>
            </span>
            <div className="flex items-center gap-2">
              <Button type="button" variant="outline" onClick={onClose}>
                {summary ? t('billing.common.close', 'Close') : t('billing.common.cancel', 'Cancel')}
              </Button>
              {!summary ? (
                <Button type="button" onClick={() => void upload()} disabled={!file || uploading}>
                  {uploading ? t('billing.payments.import.uploading', 'Uploading…') : t('billing.payments.import.action', 'Upload')}
                </Button>
              ) : (
                <Button type="button" onClick={openImport}>
                  {t('billing.payments.import.open_import', 'Open import')}
                </Button>
              )}
            </div>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
