"use client"
import * as React from 'react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { countText } from '../lib/plurals'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { Kbd, KbdShortcut } from '@open-mercato/ui/primitives/kbd'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { localTodayIso } from '../lib/dateOnly'
import { defaultChargeBehavior, type ItemStatus, type StatusChargeBehavior } from '../lib/itemStatusPeriods'
import { itemWriteErrorMessage } from '../lib/itemErrorMessages'
import type { StatusPeriodRow } from '../lib/itemStatusLabel'
import { statusName } from './ItemLineLabels'

export { serverErrorCode } from '../lib/apiErrors'

/**
 * Pause / Suspend / Grace period dialog (line-period-and-status spec §4.3).
 *
 *   target = item     POST /api/billing/items/status-periods
 *   target = period   PUT  /api/billing/items/status-periods ("Edit status":
 *                     prefilled from the period; changes its dates, charging
 *                     and reason, the status itself stays)
 *   target = account  POST /api/billing/items/status-periods/bulk, every
 *                     recurring line of the account; lines that cannot take
 *                     the status come back in `skipped` (with their
 *                     description) and are reported.
 *
 * From (default today), To (optional = open-ended), charge behaviour
 * (paused: no charge default; suspended: keep charging default; grace is a
 * flag only and always charges) and an optional reason.
 */

type Translate = ReturnType<typeof useT>

export type BulkStatusSkipReason = 'read_only' | 'overlap' | 'ended' | 'not_recurring'

export type BulkStatusResult = {
  created: Array<{ id: string; billingItemId: string }>
  skipped: Array<{ billingItemId: string; description?: string | null; reason: BulkStatusSkipReason }>
}

export type ItemStatusDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  target:
    | { kind: 'item'; itemId: string }
    | { kind: 'period'; period: StatusPeriodRow }
    | { kind: 'account'; accountId: string }
  /** Preselected status; the account dialog lets the operator switch it. */
  status: ItemStatus
  onSaved: (result?: BulkStatusResult) => void
}

/** Translated message for a status-period write error (codes read from the thrown error, see `lib/apiErrors`). */
export function statusErrorMessage(t: Translate, locale: string | null | undefined, err: unknown): string {
  return itemWriteErrorMessage(t, locale, err, t('billing.items.status.error.save', 'Could not save the status'))
}

export function ItemStatusDialog({ open, onOpenChange, target, status: initialStatus, onSaved }: ItemStatusDialogProps) {
  const t = useT()
  const locale = useLocale()
  const [status, setStatus] = React.useState<ItemStatus>(initialStatus)
  const [fromDate, setFromDate] = React.useState('')
  const [toDate, setToDate] = React.useState('')
  const [chargeBehavior, setChargeBehavior] = React.useState<StatusChargeBehavior>(defaultChargeBehavior(initialStatus))
  const [reason, setReason] = React.useState('')
  const [saving, setSaving] = React.useState(false)
  const { runMutation } = useGuardedMutation<{ target: string }>({ contextId: 'billing-item-status' })

  const editing = target.kind === 'period' ? target.period : null
  React.useEffect(() => {
    if (!open) return
    if (editing) {
      setStatus(editing.status)
      setFromDate(editing.fromDate.slice(0, 10))
      setToDate(editing.toDate ? editing.toDate.slice(0, 10) : '')
      setChargeBehavior(editing.chargeBehavior ?? defaultChargeBehavior(editing.status))
      setReason(editing.reason ?? '')
      return
    }
    setStatus(initialStatus)
    setFromDate(localTodayIso())
    setToDate('')
    setChargeBehavior(defaultChargeBehavior(initialStatus))
    setReason('')
  }, [editing, initialStatus, open])

  const changeStatus = (next: ItemStatus) => {
    setStatus(next)
    setChargeBehavior(defaultChargeBehavior(next))
  }

  const datesValid = /^\d{4}-\d{2}-\d{2}$/.test(fromDate) && (!toDate || toDate >= fromDate)
  const isAccount = target.kind === 'account'

  const handleSubmit = React.useCallback(async () => {
    if (!datesValid || saving) return
    setSaving(true)
    const body: Record<string, unknown> = {
      status,
      fromDate,
      toDate: toDate || null,
      reason: reason.trim() || null,
    }
    // Grace is a flag only: billed normally; the server ignores the behaviour.
    if (status !== 'grace') body.chargeBehavior = chargeBehavior
    try {
      if (target.kind === 'period') {
        const update: Record<string, unknown> = {
          id: target.period.id,
          fromDate,
          toDate: toDate || null,
          reason: reason.trim() || null,
        }
        if (status !== 'grace') update.chargeBehavior = chargeBehavior
        await runMutation({
          operation: () =>
            apiCallOrThrow('/api/billing/items/status-periods', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(update),
            }),
          context: { target: target.period.id },
          mutationPayload: update,
        })
        flash(t('billing.items.status.updated', '{status} updated', { status: statusName(t, status) }), 'success')
        onOpenChange(false)
        onSaved()
      } else if (target.kind === 'item') {
        body.billingItemId = target.itemId
        await runMutation({
          operation: () =>
            apiCallOrThrow('/api/billing/items/status-periods', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            }),
          context: { target: target.itemId },
          mutationPayload: body,
        })
        flash(t('billing.items.status.saved', '{status} set', { status: statusName(t, status) }), 'success')
        onOpenChange(false)
        onSaved()
      } else {
        body.billAccountId = target.accountId
        const call = await runMutation({
          operation: () =>
            apiCallOrThrow<BulkStatusResult>('/api/billing/items/status-periods/bulk', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            }),
          context: { target: target.accountId },
          mutationPayload: body,
        })
        const result: BulkStatusResult = {
          created: call.result?.created ?? [],
          skipped: call.result?.skipped ?? [],
        }
        flash(
          countText(
            t,
            'billing.accounts.items.bulk_status.saved',
            { one: '{status} set on {count} line', other: '{status} set on {count} lines' },
            result.created.length,
            locale,
            { status: statusName(t, status) },
          ),
          result.created.length > 0 ? 'success' : 'warning',
        )
        onOpenChange(false)
        onSaved(result)
      }
    } catch (err) {
      // The dialog stays open with the operator's values; the message says why.
      flash(statusErrorMessage(t, locale, err), 'error')
    } finally {
      setSaving(false)
    }
  }, [chargeBehavior, datesValid, fromDate, locale, onOpenChange, onSaved, reason, runMutation, saving, status, t, target, toDate])

  const title = isAccount
    ? t('billing.accounts.items.bulk_status.title', 'Pause / suspend all lines')
    : editing
      ? t('billing.items.status.edit_title', 'Edit status: {status}', { status: statusName(t, status) })
      : status === 'paused'
      ? t('billing.items.status.pause_title', 'Pause line')
      : status === 'suspended'
        ? t('billing.items.status.suspend_title', 'Suspend line')
        : t('billing.items.status.grace_title', 'Start grace period')

  return (
    <Dialog open={open} onOpenChange={(next) => (!saving ? onOpenChange(next) : undefined)}>
      <DialogContent
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            void handleSubmit()
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {isAccount
              ? t(
                  'billing.accounts.items.bulk_status.description',
                  'Sets the status on every recurring line of this account. CPQ lines, usage lines, lines that already have a status in the period and ended lines are skipped.',
                )
              : status === 'grace'
                ? t('billing.items.status.grace_help', 'Payment is overdue but the service stays on. The line is billed normally.')
                : t('billing.items.status.description', 'The status runs from the first day to the last day (both included). Leave the end empty for an open-ended status.')}
          </DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {isAccount ? (
            <label className="flex flex-col gap-1 text-sm sm:col-span-2">
              <span className="text-muted-foreground">{t('billing.items.status.field.status', 'Status')}</span>
              <Select value={status} onValueChange={(next) => changeStatus(next as ItemStatus)}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="paused">{statusName(t, 'paused')}</SelectItem>
                  <SelectItem value="suspended">{statusName(t, 'suspended')}</SelectItem>
                  <SelectItem value="grace">{statusName(t, 'grace')}</SelectItem>
                </SelectContent>
              </Select>
            </label>
          ) : null}
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted-foreground">{t('billing.items.status.field.from', 'From')}</span>
            <Input type="date" value={fromDate} onChange={(event) => setFromDate(event.currentTarget.value)} />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted-foreground">{t('billing.items.status.field.to', 'To (optional)')}</span>
            <Input type="date" value={toDate} min={fromDate || undefined} onChange={(event) => setToDate(event.currentTarget.value)} />
            {toDate && toDate < fromDate ? (
              <span className="text-xs text-destructive">
                {t('billing.items.status.error.end_before_start', 'The end date cannot be before the start date.')}
              </span>
            ) : (
              <span className="text-xs text-muted-foreground">
                {t('billing.items.status.field.to_help', 'Last day of the status. Empty = until resumed.')}
              </span>
            )}
          </label>
          {status !== 'grace' ? (
            <label className="flex flex-col gap-1 text-sm sm:col-span-2">
              <span className="text-muted-foreground">{t('billing.items.status.field.charge', 'Charging')}</span>
              <Select
                value={chargeBehavior}
                onValueChange={(next) => setChargeBehavior(next === 'no_charge' ? 'no_charge' : 'charge')}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="charge">{t('billing.items.status.charge.charge', 'Keep charging')}</SelectItem>
                  <SelectItem value="no_charge">{t('billing.items.status.charge.no_charge', 'No charge')}</SelectItem>
                </SelectContent>
              </Select>
              <span className="text-xs text-muted-foreground">
                {chargeBehavior === 'no_charge'
                  ? t(
                      'billing.items.status.charge.no_charge_help',
                      'No recurring charge for these days. Days already billed in advance are credited on the next Bill Run.',
                    )
                  : t('billing.items.status.charge.charge_help', 'The line keeps being billed while the status is on.')}
              </span>
            </label>
          ) : null}
          <label className="flex flex-col gap-1 text-sm sm:col-span-2">
            <span className="text-muted-foreground">{t('billing.items.status.field.reason', 'Reason (optional)')}</span>
            <Textarea rows={2} maxLength={500} value={reason} onChange={(event) => setReason(event.currentTarget.value)} />
          </label>
        </div>
        <DialogFooter className="flex items-center justify-between gap-3 sm:justify-between">
          <span className="text-xs text-muted-foreground">
            <KbdShortcut keys={['Ctrl/⌘', 'Enter']} /> {t('billing.items.form.submit_hint', 'to save,')} <Kbd>Esc</Kbd>{' '}
            {t('billing.items.form.cancel_hint', 'to discard')}
          </span>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
              {t('billing.common.cancel', 'Cancel')}
            </Button>
            <Button type="button" onClick={() => void handleSubmit()} disabled={!datesValid || saving}>
              {saving
                ? t('billing.items.form.saving', 'Saving…')
                : editing
                  ? t('billing.items.form.save', 'Save changes')
                  : t('billing.items.status.submit', 'Set status')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
