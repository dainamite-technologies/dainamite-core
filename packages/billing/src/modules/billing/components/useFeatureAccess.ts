"use client"
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { featureAccessOf, type FeatureAccess } from '../lib/featureAccess'

/**
 * Access to one ACL feature for the signed-in user, from the backend chrome
 * payload (no extra request). See `lib/featureAccess.ts`.
 */
export function useFeatureAccess(feature: string): FeatureAccess {
  const { payload, isLoading } = useBackendChrome()
  return featureAccessOf({ payload, isLoading }, feature)
}
