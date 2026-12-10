"use client"
import * as React from 'react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'

/** A date-only value formatted in UTC, so no timezone shifts it by a day. */
function formatDay(day: string, locale: string): string {
  const parsed = new Date(`${day}T00:00:00.000Z`)
  if (Number.isNaN(parsed.getTime())) return day
  return new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeZone: 'UTC' }).format(parsed)
}

/**
 * Amber callout at the top of the Billing tab of an ARC `amend` / `cancel`
 * order that the activation guard would block (Part 2, 6c): its earliest
 * activation date is after today or, for a dated amendment (UC-C5, CA2),
 * after its effective date. The guard rejects such an activation with 422.
 */
export function EarliestActivationNotice({ date, effectiveDate = null }: { date: string; effectiveDate?: string | null }) {
  const t = useT()
  const locale = useLocale()
  const formatted = React.useMemo(() => formatDay(date, locale), [date, locale])
  const formattedEffective = React.useMemo(() => (effectiveDate ? formatDay(effectiveDate, locale) : null), [effectiveDate, locale])
  return (
    <Alert status="warning">
      <AlertDescription>
        {formattedEffective
          ? t(
              'cpq_billing_connector.orderSetup.earliestEffectiveDate',
              'This amendment takes effect on {effectiveDate}, before billing for this subscription starts on {date}. Activation is blocked until its effective date is {date} or later.',
              { date: formatted, effectiveDate: formattedEffective },
            )
          : t(
              'cpq_billing_connector.orderSetup.earliestActivation',
              'This amendment can be activated from {date}, when billing for this subscription starts. Activating earlier is blocked.',
              { date: formatted },
            )}
      </AlertDescription>
    </Alert>
  )
}
