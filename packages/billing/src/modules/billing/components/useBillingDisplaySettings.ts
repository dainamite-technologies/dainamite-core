"use client"
import * as React from 'react'
import { useLocale } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { formatBillingDay } from '../lib/displayDate'
import { displayPeriodEnd, type ServicePeriodEndDisplay } from '../lib/linePeriod'

export type BillingDisplaySettings = {
  servicePeriodEndDisplay: ServicePeriodEndDisplay
  allowFutureProcessingDates: boolean
}

const FALLBACK: BillingDisplaySettings = { servicePeriodEndDisplay: 'last_day', allowFutureProcessingDates: false }

/** One screen has many cells that need the settings: they share one request. */
const SHARE_MS = 30_000
let shared: { at: number; scope: number; request: Promise<BillingDisplaySettings> } | null = null

/** After the settings were saved: the next screen reads them again. */
export function forgetBillingDisplaySettings(): void {
  shared = null
}

function readSettings(scope: number): Promise<BillingDisplaySettings> {
  if (shared && shared.scope === scope && Date.now() - shared.at < SHARE_MS) return shared.request
  const entry = {
    at: Date.now(),
    scope,
    request: apiCall<BillingDisplaySettings>('/api/billing/display-settings')
      .then((call) => {
        if (call.ok && call.result) return call.result
        throw new Error('display settings unavailable')
      })
      .catch(() => {
        // Not shared: the next screen asks again.
        if (shared === entry) shared = null
        return FALLBACK
      }),
  }
  shared = entry
  return entry.request
}

/** Null while loading; the defaults when the settings cannot be read. */
export function useBillingDisplaySettings(): BillingDisplaySettings | null {
  const scope = useOrganizationScopeVersion()
  const [loaded, setLoaded] = React.useState<{ scope: number; settings: BillingDisplaySettings } | null>(null)
  React.useEffect(() => {
    let cancelled = false
    void readSettings(scope).then((settings) => {
      if (!cancelled) setLoaded({ scope, settings })
    })
    return () => {
      cancelled = true
    }
  }, [scope])
  return loaded?.scope === scope ? loaded.settings : null
}

/**
 * Formats the end of a service period the way the organization wants to read
 * it (`servicePeriodEndDisplay`), on every screen as on the PDF: the stored
 * last day, or the day after it ("Dec 16 - Jan 16"). Display only. Shows "…"
 * until the setting is known, so a date never changes in front of the reader.
 */
export function useServicePeriodEnd(): (end: Date | string | null | undefined) => string {
  const locale = useLocale()
  const mode = useBillingDisplaySettings()?.servicePeriodEndDisplay
  return React.useCallback(
    (end) => {
      if (!end) return formatBillingDay(end, locale)
      return mode ? formatBillingDay(displayPeriodEnd(end, mode), locale) : '…'
    },
    [locale, mode],
  )
}
