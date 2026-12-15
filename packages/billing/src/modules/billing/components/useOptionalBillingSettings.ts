"use client"
import * as React from 'react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { mayCall, QUIET_FORBIDDEN_HEADERS } from '../lib/featureAccess'
import { useFeatureAccess } from './useFeatureAccess'

/**
 * `GET /api/billing/settings` for screens that only use it as a hint (VAT
 * categories, default VAT rate, the online top-up capability). That route
 * needs `billing.settings.view`, which an operator role often lacks
 * (Walix iteration 2, B3): the framework then toasted "Access denied" and the
 * un-caught `ForbiddenError` reached the console. Here the route is not called
 * without the feature, a 403 without the shell's feature list stays quiet, and
 * every failure reads as `null` (the caller keeps its default).
 *
 * `enabled = false` skips the read (e.g. only a role that may start a top-up
 * needs the gateway capability). `onLoaded` runs once per successful read,
 * for callers that prefill form state from it.
 */
export function useOptionalBillingSettings<T>(enabled = true, onLoaded?: (response: T) => void): T | null {
  const access = useFeatureAccess('billing.settings.view')
  const canCall = enabled && mayCall(access)
  const [response, setResponse] = React.useState<T | null>(null)
  const onLoadedRef = React.useRef(onLoaded)
  React.useEffect(() => {
    onLoadedRef.current = onLoaded
  }, [onLoaded])
  React.useEffect(() => {
    if (!canCall) return
    let cancelled = false
    apiCall<T>('/api/billing/settings', { headers: { ...QUIET_FORBIDDEN_HEADERS } })
      .then((call) => {
        if (cancelled) return
        const result = call.ok ? call.result : null
        setResponse(result)
        if (result) onLoadedRef.current?.(result)
      })
      .catch(() => {
        if (!cancelled) setResponse(null)
      })
    return () => {
      cancelled = true
    }
  }, [canCall])
  return canCall ? response : null
}
