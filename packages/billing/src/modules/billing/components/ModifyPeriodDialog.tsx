"use client"
import * as React from 'react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Kbd, KbdShortcut } from '@open-mercato/ui/primitives/kbd'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { serverErrorCode } from '../lib/apiErrors'
import { formatBillingDay } from '../lib/displayDate'
import { MAX_GRACE_DAYS, graceEndBounds, graceReferenceDay, isoPlusDays } from '../lib/graceDates'

/**
 * "Modify Period" on the reservation panel (Walix iteration 5, item 3): the
 * last day of the grace the account is in now, and the renewal grace days of
 * the following periods (the same value as in the account form). A last day
 * that has already passed suspends the account, so it is confirmed first.
 * The form starts from `funding` on mount: mount it when it opens.
 */

export type ModifyPeriodFunding = {
  state: 'not_started' | 'funded' | 'grace' | 'lapsed' | null
  graceUntil?: string | null
  unfundedFrom?: string | null
  lastDecisionDate?: string | null
  renewalGraceDays?: number | null
  defaultRenewalGraceDays?: number
}

type SaveResult = { state: string | null; graceUntil: string | null; outcome: string }

export type GraceDateCheck = 'unchanged' | 'valid' | 'ended' | 'out_of_range'

/** What saving `date` as the last day of the running grace would mean. */
export function checkGraceDate(date: string, funding: ModifyPeriodFunding, todayUtc: string): GraceDateCheck {
  const current = funding.graceUntil?.slice(0, 10) ?? ''
  if (date === current) return 'unchanged'
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return 'out_of_range'
  const bounds = graceEndBounds((funding.unfundedFrom ?? current).slice(0, 10))
  if (date < bounds.from || date > bounds.to) return 'out_of_range'
  return date < graceReferenceDay(funding.lastDecisionDate, todayUtc) ? 'ended' : 'valid'
}

/** Empty = the organization default (null); undefined = not whole days from 0 to 27. */
export function parseGraceDays(value: string): number | null | undefined {
  const text = value.trim()
  if (!text) return null
  if (!/^\d{1,2}$/.test(text) || Number(text) > MAX_GRACE_DAYS) return undefined
  return Number(text)
}

export function ModifyPeriodDialog({
  open,
  onOpenChange,
  accountId,
  funding,
  onSaved,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  accountId: string
  funding: ModifyPeriodFunding
  onSaved: () => void
}) {
  const t = useT()
  const locale = useLocale()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const { runMutation } = useGuardedMutation<{ accountId: string }>({ contextId: 'billing-modify-period' })
  const inGrace = funding.state === 'grace' && Boolean(funding.graceUntil)
  const currentEnd = inGrace ? (funding.graceUntil as string).slice(0, 10) : ''
  const storedDays = funding.renewalGraceDays == null ? '' : String(funding.renewalGraceDays)
  const [graceUntil, setGraceUntil] = React.useState(currentEnd)
  const [renewalDays, setRenewalDays] = React.useState(storedDays)
  const [saving, setSaving] = React.useState(false)

  const today = new Date().toISOString().slice(0, 10)
  const dateCheck = inGrace ? checkGraceDate(graceUntil, funding, today) : 'unchanged'
  const bounds = inGrace ? graceEndBounds((funding.unfundedFrom ?? currentEnd).slice(0, 10)) : null
  const days = parseGraceDays(renewalDays)
  const daysChanged = days !== undefined && days !== (funding.renewalGraceDays ?? null)
  const dateChanged = dateCheck === 'valid' || dateCheck === 'ended'
  const canSave = !saving && dateCheck !== 'out_of_range' && days !== undefined && (dateChanged || daysChanged)
  const day = (iso: string) => formatBillingDay(iso, locale)

  // The question lies on top of this dialog: clicks in it are "outside" clicks here and must not close the form.
  const [asking, setAsking] = React.useState(false)
  React.useEffect(() => {
    if (!asking) return
    // Ctrl/Cmd+Enter also confirms the question. Held down, the key press that opened it would answer it.
    const dropRepeatedEnter = (event: KeyboardEvent) => {
      if (!event.repeat || event.key !== 'Enter') return
      event.preventDefault()
      event.stopPropagation()
    }
    window.addEventListener('keydown', dropRepeatedEnter, true)
    return () => window.removeEventListener('keydown', dropRepeatedEnter, true)
  }, [asking])

  const askSuspension = () =>
    confirm({
      title: t('billing.funding.modify.confirm.title', 'Suspend the account?'),
      text: t(
        'billing.funding.modify.confirm.text',
        'The grace period would end on {date}, which has already passed. As a result, this account will be suspended. Are you sure?',
        { date: day(graceUntil) },
      ),
      confirmText: t('billing.funding.modify.confirm.button', 'Suspend account'),
      variant: 'destructive',
    })

  const confirmSuspension = async (): Promise<boolean> => {
    setAsking(true)
    try {
      return await askSuspension()
    } finally {
      // After the click that answered has finished.
      setTimeout(() => setAsking(false), 0)
    }
  }

  const save = async (confirmLapse: boolean): Promise<SaveResult | null> => {
    const body = {
      ...(dateChanged ? { graceUntil, expectedGraceUntil: currentEnd } : {}),
      ...(daysChanged ? { renewalGraceDays: days } : {}),
      ...(confirmLapse ? { confirmLapse: true } : {}),
    }
    try {
      const call = await runMutation({
        operation: () =>
          apiCallOrThrow<SaveResult>(`/api/billing/accounts/${encodeURIComponent(accountId)}/funding/modify-grace`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
        context: { accountId },
        mutationPayload: body,
      })
      return call.result ?? null
    } catch (err) {
      // The server's day may be ahead of the one this dialog was opened on.
      if (!confirmLapse && serverErrorCode(err) === 'billing.funding.grace_end_passed') {
        return (await confirmSuspension()) ? save(true) : null
      }
      throw err
    }
  }

  const handleSubmit = async () => {
    if (!canSave) return
    if (dateCheck === 'ended' && !(await confirmSuspension())) return
    setSaving(true)
    try {
      const result = await save(dateCheck === 'ended')
      if (!result) return
      if (result.outcome === 'lapsed') {
        flash(t('billing.funding.modify.saved_lapsed', 'The grace period has ended and the account is suspended.'), 'warning')
      } else if (result.outcome === 'restored') {
        flash(t('billing.funding.modify.saved_restored', 'The wallet covers the period: the account is funded again.'), 'success')
      } else {
        flash(t('billing.funding.modify.saved', 'Grace period changed'), 'success')
      }
      onOpenChange(false)
      onSaved()
    } catch (err) {
      const code = serverErrorCode(err)
      flash(
        code === 'billing.funding.not_in_grace' || code === 'billing.funding.grace_changed'
          ? t('billing.funding.modify.error.changed', 'The funding of this account changed in the meantime. Check the new values and try again.')
          : t('billing.funding.modify.error.save', 'Could not change the grace period'),
        'error',
      )
      // Shows the values of today behind the message.
      if (code === 'billing.funding.not_in_grace' || code === 'billing.funding.grace_changed') onSaved()
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <Dialog open={open} onOpenChange={(next) => (!saving && !asking ? onOpenChange(next) : undefined)}>
        <DialogContent
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault()
              // The question listens on window for the same keys: this press must not reach it.
              event.stopPropagation()
              void handleSubmit()
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>{t('billing.funding.modify.title', 'Modify Period')}</DialogTitle>
            <DialogDescription>
              {t(
                'billing.funding.modify.description',
                'Change how long the service stays on without a payment, in the current period and in the following ones.',
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-5">
            <section className="flex flex-col gap-1 text-sm">
              <h4 className="font-medium">{t('billing.funding.modify.current', 'Current period')}</h4>
              {inGrace && bounds ? (
                <label className="flex flex-col gap-1">
                  <span className="text-muted-foreground">{t('billing.funding.panel.grace_until', 'Grace until')}</span>
                  <Input
                    type="date"
                    value={graceUntil}
                    min={bounds.from}
                    max={bounds.to}
                    aria-invalid={dateCheck === 'out_of_range' || undefined}
                    aria-describedby="billing-modify-period-current-help"
                    onChange={(event) => setGraceUntil(event.currentTarget.value)}
                  />
                  <span
                    id="billing-modify-period-current-help"
                    aria-live="polite"
                    className={`text-xs ${dateCheck === 'out_of_range' || dateCheck === 'ended' ? 'text-status-error-text' : 'text-muted-foreground'}`}
                  >
                    {dateCheck === 'out_of_range'
                      ? t('billing.funding.modify.current_range', 'Choose a day from {from} to {to}.', { from: day(bounds.from), to: day(bounds.to) })
                      : dateCheck === 'ended'
                        ? t('billing.funding.modify.current_ended', 'This day has already passed: saving suspends the account.')
                        : t(
                            'billing.funding.modify.current_help',
                            'Unfunded since {from}. The service stays on through {until}; without a payment the account is suspended from {next}.',
                            { from: day(bounds.from), until: day(graceUntil), next: day(isoPlusDays(graceUntil, 1)) },
                          )}
                  </span>
                </label>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {t('billing.funding.modify.not_in_grace', 'The account is not in a grace period now, so there is no current grace to change.')}
                </p>
              )}
            </section>
            <section className="flex flex-col gap-1 text-sm">
              <h4 className="font-medium">{t('billing.funding.modify.next', 'Following periods')}</h4>
              <label className="flex flex-col gap-1">
                <span className="text-muted-foreground">{t('billing.accounts.form.renewal_grace', 'Renewal grace (days)')}</span>
                <Input
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={MAX_GRACE_DAYS}
                  value={renewalDays}
                  placeholder={String(funding.defaultRenewalGraceDays ?? 0)}
                  aria-invalid={days === undefined || undefined}
                  aria-describedby="billing-modify-period-next-help"
                  onChange={(event) => setRenewalDays(event.currentTarget.value)}
                />
                <span
                  id="billing-modify-period-next-help"
                  aria-live="polite"
                  className={`text-xs ${days === undefined ? 'text-status-error-text' : 'text-muted-foreground'}`}
                >
                  {days === undefined
                    ? t('billing.validation.grace_days_range', 'Enter whole days from 0 to 27')
                    : t(
                        'billing.funding.modify.next_help',
                        'Used from the next renewal on; the current period does not change. Empty = the organization default ({days}).',
                        { days: funding.defaultRenewalGraceDays ?? 0 },
                      )}
                </span>
              </label>
            </section>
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
              <Button type="button" onClick={() => void handleSubmit()} disabled={!canSave}>
                {saving ? t('billing.items.form.saving', 'Saving…') : t('billing.items.form.save', 'Save changes')}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {ConfirmDialogElement}
    </>
  )
}
