import { apiErrorText, type TranslateText } from '../../lib/quoteErrorText'

/** The quote status the Review step's `submitAction` moves the quote to, if any. */
export function reviewTargetStatus(submitAction: string): 'in_approval' | 'with_customer' | null {
  if (submitAction === 'submit_for_approval') return 'in_approval'
  if (submitAction === 'send_to_customer') return 'with_customer'
  return null
}

/** The part of `apiCall` the submit needs (`@open-mercato/ui/backend/utils/apiCall`). */
export type StatusCall = (
  url: string,
  init: RequestInit,
) => Promise<{ ok: boolean; status: number; result: unknown }>

export type ReviewSubmitResult = { ok: true } | { ok: false; message: string }

/**
 * Moves the quote to the status of the step's `submitAction`. A refusal
 * (e.g. 422 `PRICING_UNAVAILABLE` on `send_to_customer`) comes back as a
 * translated message, so the step shows it and does not finish the wizard.
 */
export async function submitReviewStatus(
  call: StatusCall,
  t: TranslateText,
  quoteId: string | null | undefined,
  submitAction: string,
): Promise<ReviewSubmitResult> {
  const targetStatus = quoteId ? reviewTargetStatus(submitAction) : null
  if (!quoteId || !targetStatus) return { ok: true }
  const res = await call(`/api/cpq/quotes/${quoteId}/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ targetStatus }),
  })
  if (res.ok) return { ok: true }
  return { ok: false, message: apiErrorText(t, res.result, res.status) }
}
