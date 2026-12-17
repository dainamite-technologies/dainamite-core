"use client"
import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Switch } from '@open-mercato/ui/primitives/switch'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { KbdShortcut } from '@open-mercato/ui/primitives/kbd'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCallOrThrow, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { normalizeCrudServerError } from '@open-mercato/ui/backend/utils/serverErrors'

/**
 * CPQ settings (spec 2026-12-10 CPQ dated fulfillment operations, CD1 / CD2 /
 * CD4): future processing dates and the daily status schedule time; plus
 * activation dates before the order date and how new subscriptions are named.
 * Cmd/Ctrl+Enter saves, Escape puts back the saved values.
 */

type Settings = {
  id: string
  allowFutureProcessingDates: boolean
  statusScheduleTime: string
  allowActivationBeforeOrderDate: boolean
  subscriptionNaming: 'lines' | 'code'
  updatedAt: string | null
}

type SettingsResponse = {
  settings: Settings
  capabilities: { scheduler: boolean }
}

const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/

export default function CpqSettingsPage() {
  const t = useT()
  const [loaded, setLoaded] = React.useState<SettingsResponse | null>(null)
  const [values, setValues] = React.useState<Settings | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)

  const loadErrorText = t('cpq.settings.errors.load', 'Could not load the CPQ settings')
  const load = React.useCallback(async () => {
    const result = await readApiResultOrThrow<SettingsResponse>('/api/cpq/settings')
    setError(null)
    setLoaded(result)
    setValues(result.settings)
  }, [])

  React.useEffect(() => {
    let cancelled = false
    readApiResultOrThrow<SettingsResponse>('/api/cpq/settings').then(
      (result) => {
        if (cancelled) return
        setLoaded(result)
        setValues(result.settings)
      },
      (err: unknown) => {
        if (!cancelled) setError(normalizeCrudServerError(err).message || loadErrorText)
      },
    )
    return () => {
      cancelled = true
    }
  }, [loadErrorText])

  const timeValid = values ? TIME_PATTERN.test(values.statusScheduleTime.trim()) : true
  const dirty =
    !!values &&
    !!loaded &&
    (values.allowFutureProcessingDates !== loaded.settings.allowFutureProcessingDates ||
      values.allowActivationBeforeOrderDate !== loaded.settings.allowActivationBeforeOrderDate ||
      values.subscriptionNaming !== loaded.settings.subscriptionNaming ||
      values.statusScheduleTime.trim() !== loaded.settings.statusScheduleTime)

  const handleSave = React.useCallback(async () => {
    if (!values || !loaded || saving) return
    if (!TIME_PATTERN.test(values.statusScheduleTime.trim())) {
      flash(t('cpq.settings.errors.timeInvalid', 'Enter the time as HH:MM on a 24-hour clock, for example 05:15.'), 'error')
      return
    }
    setSaving(true)
    try {
      const body: Record<string, unknown> = {}
      if (values.allowFutureProcessingDates !== loaded.settings.allowFutureProcessingDates) {
        body.allowFutureProcessingDates = values.allowFutureProcessingDates
      }
      if (values.allowActivationBeforeOrderDate !== loaded.settings.allowActivationBeforeOrderDate) {
        body.allowActivationBeforeOrderDate = values.allowActivationBeforeOrderDate
      }
      if (values.subscriptionNaming !== loaded.settings.subscriptionNaming) {
        body.subscriptionNaming = values.subscriptionNaming
      }
      if (values.statusScheduleTime.trim() !== loaded.settings.statusScheduleTime) {
        body.statusScheduleTime = values.statusScheduleTime.trim()
      }
      await apiCallOrThrow('/api/cpq/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      flash(t('cpq.settings.saved', 'CPQ settings saved'), 'success')
      // A failed re-read keeps the edited values; the save itself succeeded.
      await load().catch(() => undefined)
    } catch (err) {
      const normalized = normalizeCrudServerError(err) as { message?: string; code?: string; fieldErrors?: Record<string, unknown> }
      const raw = normalized.message ?? ''
      let message = raw || t('cpq.settings.errors.save', 'Saving failed')
      if (normalized.code === 'cpq.settings.schedule_rejected' || raw.startsWith('cpq.settings.schedule_rejected')) {
        message = t('cpq.settings.errors.scheduleRejected', 'The scheduler refused the new run time, so nothing was saved. Check the scheduler limits and try again.')
      } else if (normalized.fieldErrors?.statusScheduleTime) {
        message = t('cpq.settings.errors.timeInvalid', 'Enter the time as HH:MM on a 24-hour clock, for example 05:15.')
      }
      flash(message, 'error')
    } finally {
      setSaving(false)
    }
  }, [load, loaded, saving, t, values])

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      void handleSave()
    } else if (event.key === 'Escape' && loaded) {
      event.preventDefault()
      setValues(loaded.settings)
    }
  }

  const set = <K extends keyof Settings>(key: K, value: Settings[K]) =>
    setValues((prev) => (prev ? { ...prev, [key]: value } : prev))

  return (
    <Page>
      <PageHeader title={t('cpq.settings.title', 'CPQ')} />
      <PageBody>
        {error ? (
          <ErrorMessage label={error} />
        ) : !values || !loaded ? (
          <LoadingMessage label={t('cpq.settings.loading', 'Loading the CPQ settings...')} />
        ) : (
          <div className="flex flex-col gap-6" onKeyDown={handleKeyDown}>
            <section className="rounded-lg border bg-card p-6 grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="sm:col-span-2">
                <h2 className="text-base font-semibold">{t('cpq.settings.statusSchedule.title', 'Subscription status schedule')}</h2>
                <p className="text-sm text-muted-foreground">
                  {t(
                    'cpq.settings.statusSchedule.help',
                    'Every day at this time, scheduled pauses, suspensions, grace periods and terminations whose date has come are applied, and stops whose end date has passed end.',
                  )}
                </p>
              </div>
              <label className="flex flex-col gap-1 text-sm">
                <span className="text-muted-foreground">{t('cpq.settings.statusSchedule.time', 'Daily run time (UTC)')}</span>
                <Input
                  type="time"
                  step="60"
                  value={values.statusScheduleTime}
                  aria-invalid={!timeValid}
                  onChange={(event) => set('statusScheduleTime', event.currentTarget.value)}
                />
                <span className="text-xs text-muted-foreground">
                  {t('cpq.settings.statusSchedule.timeHelp', '24-hour clock in UTC, for example 00:15.')}
                </span>
              </label>
              {!loaded.capabilities.scheduler ? (
                <div className="flex items-start sm:col-span-2">
                  <Tag variant="neutral">
                    {t('cpq.settings.statusSchedule.unavailable', 'The scheduler module is not installed: the time is saved but nothing runs on its own.')}
                  </Tag>
                </div>
              ) : null}
            </section>

            <section className="rounded-lg border bg-card p-6 grid grid-cols-1 gap-4">
              <h2 className="text-base font-semibold">{t('cpq.settings.futureDates.title', 'Processing dates')}</h2>
              <div className="flex items-center justify-between gap-3">
                <span className="flex flex-col gap-1 text-sm">
                  <span>{t('cpq.settings.futureDates.label', 'Allow processing dates after today')}</span>
                  <span className="text-xs text-muted-foreground">
                    {t(
                      'cpq.settings.futureDates.help',
                      'For demo instances only: operator-chosen dates, such as running the status schedule as of a day, may then be after today (UTC).',
                    )}
                  </span>
                </span>
                <Switch
                  checked={values.allowFutureProcessingDates === true}
                  onCheckedChange={(next) => set('allowFutureProcessingDates', next === true)}
                  aria-label={t('cpq.settings.futureDates.label', 'Allow processing dates after today')}
                />
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="flex flex-col gap-1 text-sm">
                  <span>{t('cpq.settings.activationBeforeOrder.label', 'Allow activation dates before the order date')}</span>
                  <span className="text-xs text-muted-foreground">
                    {t(
                      'cpq.settings.activationBeforeOrder.help',
                      'For orders entered after the installation: the activation (installation) date may then be before the day the order was entered.',
                    )}
                  </span>
                </span>
                <Switch
                  checked={values.allowActivationBeforeOrderDate === true}
                  onCheckedChange={(next) => set('allowActivationBeforeOrderDate', next === true)}
                  aria-label={t('cpq.settings.activationBeforeOrder.label', 'Allow activation dates before the order date')}
                />
              </div>
            </section>

            <section className="rounded-lg border bg-card p-6 grid grid-cols-1 gap-4">
              <h2 className="text-base font-semibold">{t('cpq.settings.subscriptionNaming.title', 'Subscriptions')}</h2>
              <div className="flex items-center justify-between gap-3">
                <span className="flex flex-col gap-1 text-sm">
                  <span>{t('cpq.settings.subscriptionNaming.label', 'Name new subscriptions by their code')}</span>
                  <span className="text-xs text-muted-foreground">
                    {t(
                      'cpq.settings.subscriptionNaming.help',
                      'A new subscription is then named by its code (for example SUB-2026-00002) instead of its offering names. Existing subscriptions keep their names.',
                    )}
                  </span>
                </span>
                <Switch
                  checked={values.subscriptionNaming === 'code'}
                  onCheckedChange={(next) => set('subscriptionNaming', next === true ? 'code' : 'lines')}
                  aria-label={t('cpq.settings.subscriptionNaming.label', 'Name new subscriptions by their code')}
                />
              </div>
            </section>

            <div className="flex items-center justify-end gap-3">
              <span className="text-xs text-muted-foreground">
                <KbdShortcut keys={['Ctrl/⌘', 'Enter']} /> {t('cpq.settings.saveHint', 'to save')}
              </span>
              <Button type="button" variant="outline" onClick={() => setValues(loaded.settings)} disabled={saving || !dirty}>
                {t('cpq.settings.reset', 'Reset')}
              </Button>
              <Button type="button" onClick={() => void handleSave()} disabled={saving || !dirty}>
                {saving ? t('cpq.settings.saving', 'Saving...') : t('cpq.settings.save', 'Save')}
              </Button>
            </div>
          </div>
        )}
      </PageBody>
    </Page>
  )
}
