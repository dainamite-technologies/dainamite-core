"use client"
import * as React from 'react'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import type { AccountWorkspaceSummary } from '../../lib/accountSummary'

/**
 * `GET /api/billing/accounts/{id}/summary`, read once per account page and
 * shared by the summary cards, the Overview (grace days) and the header
 * funding tag. Null while it loads and when it cannot be read: the summary is
 * informational, so a failure only hides what it feeds. Bump `refreshKey` to
 * read it again.
 */
export function useAccountSummary(accountId: string, refreshKey: number): AccountWorkspaceSummary | null {
  const [summary, setSummary] = React.useState<AccountWorkspaceSummary | null>(null)
  React.useEffect(() => {
    if (!accountId) return
    let cancelled = false
    readApiResultOrThrow<AccountWorkspaceSummary>(`/api/billing/accounts/${encodeURIComponent(accountId)}/summary`)
      .then((result) => {
        if (!cancelled) setSummary(result)
      })
      .catch(() => {
        if (!cancelled) setSummary(null)
      })
    return () => {
      cancelled = true
    }
  }, [accountId, refreshKey])
  return summary
}
