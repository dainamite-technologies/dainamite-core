"use client"

import * as React from 'react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { accountFundingLabel } from '../../lib/accountFundingLabel'
import { formatBillingDay } from '../../lib/displayDate'

/**
 * "Grace until 21/12/2026" / "Lapsed since 22/12/2026" next to the account
 * status; nothing for a funded account or outside funded prepaid.
 */
export function AccountFundingTag({
  account,
  fundedPrepaid,
}: {
  account: { funding_state?: string | null; grace_until?: string | null }
  fundedPrepaid: boolean
}) {
  const t = useT()
  const locale = useLocale()
  const label = accountFundingLabel(account, fundedPrepaid)
  if (!label) return null
  const date = label.date ? formatBillingDay(label.date, locale) : null
  if (label.kind === 'grace') {
    return (
      <Tag variant="warning">
        {date
          ? t('billing.accounts.state.grace_until', 'Grace until {date}', { date })
          : t('billing.funding.state.grace', 'Grace')}
      </Tag>
    )
  }
  return (
    <Tag variant="error">
      {date
        ? t('billing.accounts.state.lapsed_since', 'Lapsed since {date}', { date })
        : t('billing.funding.state.lapsed', 'Lapsed')}
    </Tag>
  )
}
