import { hasFeature } from '@open-mercato/shared/security/features'

/**
 * Whether the signed-in user may call a route gated on `feature`, from the
 * backend chrome payload the shell already holds (Walix iteration 2, B3).
 *
 * The framework's `apiFetch` shows an "Access denied" toast and throws
 * `ForbiddenError` on every 403 that names a feature, before the caller can
 * catch it. A panel that reads an optional route the role may lack therefore
 * must not call it at all, rather than catch the error afterwards.
 *
 * - `granted` / `denied`: the payload is loaded; `hasFeature` is wildcard aware.
 * - `pending`: the payload is still loading; wait instead of calling.
 * - `unknown`: no payload (no shell provider, or its load failed); the caller
 *   may read quietly (`QUIET_FORBIDDEN_HEADERS`) and treat a 403 as "hidden".
 * Pure.
 */
export type FeatureAccess = 'granted' | 'denied' | 'pending' | 'unknown'

export function featureAccessOf(
  chrome: { payload: { grantedFeatures?: readonly string[] | null } | null; isLoading: boolean },
  feature: string,
): FeatureAccess {
  if (chrome.payload) return hasFeature(chrome.payload.grantedFeatures ?? [], feature) ? 'granted' : 'denied'
  return chrome.isLoading ? 'pending' : 'unknown'
}

/** True once the route may be called (`granted`, or `unknown` with a quiet read). */
export function mayCall(access: FeatureAccess): boolean {
  return access === 'granted' || access === 'unknown'
}

/**
 * Request headers that make `apiFetch` hand a 403 back to the caller as a
 * plain response (no toast, no thrown `ForbiddenError`). For optional reads.
 */
export const QUIET_FORBIDDEN_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'x-om-forbidden-redirect': '0',
})
