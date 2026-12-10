import { NextResponse } from 'next/server'
import { z } from 'zod'
import { OptimisticLockError } from '@mikro-orm/core'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { cpqContextError, resolveCpqRouteContext } from '../../../context'
import { CPQ_ORDER_RESOURCE_KIND, runCpqMutationGuards } from '../../../_helpers/quoteMutationGuard'
import { cpqErrorDoc } from '../../../_helpers/quoteRouteOpenApi'
import { catalogRuleErrorResponse } from '../../../_helpers/catalogRuleErrors'
import { cpqOrderActivateSchema } from '../../../../data/validators'
import { AMEND_ONLY_EFFECTIVE_DATE_ERROR, isOrderError } from '../../../../services/cpqOrderService'
import { resolveAuditActor } from '../../../../lib/auditActor'
import type { DefaultCpqOrderService } from '../../../../services/cpqOrderService'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['cpq.orders.manage'] },
}

export async function POST(req: Request, { params }: { params: Promise<{ orderId: string }> }) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const { orderId } = await params
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId }
    // Optional body (spec 2026-12-10 dated fulfillment operations, UC-C1):
    // no body or `{}` activates as before.
    const text = await req.text()
    const parsed = cpqOrderActivateSchema.safeParse(text.trim() ? JSON.parse(text) : {})
    if (!parsed.success) {
      return NextResponse.json({ error: 'Validation error', details: parsed.error.flatten() }, { status: 400 })
    }
    const body = parsed.data
    const service = ctx.container.resolve('cpqOrderService') as DefaultCpqOrderService
    // CA2 (UC-C5): an amendment with a chosen effective date tells the guards
    // that date, so a billing guard compares it instead of today. Null for
    // other orders, undated amendments and a missing order (answered 404 below).
    const guardContext = await service.getActivationGuardContext(orderId, scope)
    // UC-C5 follow-up: `effectiveDate` overrides the amend date at activation;
    // on another order type it is a validation error, like from-subscription.
    if (body.effectiveDate != null && guardContext && guardContext.quoteType !== 'amend') {
      return NextResponse.json(
        { error: 'Validation error', details: { fieldErrors: { effectiveDate: [AMEND_ONLY_EFFECTIVE_DATE_ERROR] } } },
        { status: 400 },
      )
    }
    // The date the activation will use: the body's override (null clears),
    // otherwise the order's own.
    const effectiveDate = body.effectiveDate !== undefined ? body.effectiveDate : guardContext?.effectiveDate ?? null

    // Registered mutation guards run first (resource kind `cpq.order`,
    // action `activate`). CPQ owns no rule here: add-on packages use the hook
    // — e.g. the billing connector blocks activating an amendment before
    // billing of the subscription has started. A blocked guard's body and
    // status are returned as-is.
    const guard = await runCpqMutationGuards(ctx, req, {
      resourceKind: CPQ_ORDER_RESOURCE_KIND,
      resourceId: orderId,
      operation: 'update',
      mutationPayload: {
        action: 'activate',
        orderId,
        // Rule 5: guards see the chosen installation date (absent = today).
        ...(body.activationDate ? { activationDate: body.activationDate } : {}),
        ...(guardContext?.quoteType === 'amend' && effectiveDate ? { effectiveDate } : {}),
      },
    })
    if (!guard.ok) return guard.response

    const result = await service.activateOrder(orderId, scope, {
      activationDate: body.activationDate,
      activateSubscription: body.activateSubscription,
      // UC-C5 rule 12: the operator, on every change log the activation writes.
      performedByUserId: resolveAuditActor(ctx.auth),
      // UC-C5 follow-up: amend orders only (checked above and in the service).
      ...(body.effectiveDate !== undefined ? { effectiveDate: body.effectiveDate } : {}),
      // UC-C2: device details per order line that becomes an asset.
      ...(body.fulfillmentValues ? { fulfillmentValues: body.fulfillmentValues } : {}),
    })
    // Callback failures are caught and logged by the wrapper, so a committed
    // activation still answers 200.
    await guard.runAfterSuccess()
    return NextResponse.json(result)
  } catch (err) {
    if (err instanceof SyntaxError) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }
    const ruleResponse = catalogRuleErrorResponse(err)
    if (ruleResponse) return ruleResponse
    if (isOrderError(err)) {
      return NextResponse.json({ error: err.message, ...err.details }, { status: err.status })
    }
    // XD-250 ARC: optimistic-lock collision on subscription.version when two
    // ARC orders touching the same sub race to activate. Spec § Risks:
    // "second activation gets 409, order stays in pending_activation,
    // retryable". Constructor-name fallback survives Turbopack class drift.
    if (
      err instanceof OptimisticLockError ||
      (err &&
        typeof err === 'object' &&
        (err as { constructor?: { name?: string } }).constructor?.name === 'OptimisticLockError')
    ) {
      return NextResponse.json(
        { error: 'Concurrent modification detected', details: (err as Error).message },
        { status: 409 },
      )
    }
    const errObj = err as Record<string, unknown>
    if (typeof errObj?.status === 'number' && typeof errObj?.error === 'string') {
      return NextResponse.json({ error: errObj.error }, { status: errObj.status as number })
    }
    console.error('[cpq/orders/[orderId]/activate.POST]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'CPQ Orders',
  summary: 'Activate a CPQ order',
  pathParams: z.object({ orderId: z.string().uuid() }),
  methods: {
    POST: {
      summary: 'Activate a CPQ order and provision customer inventory',
      description:
        'Moves a `draft` / `pending_activation` order to `active` and creates or updates the customer subscriptions and ' +
        'assets: a new-sale order creates its subscription, an ARC order (amend / renew / cancel) applies its changes to ' +
        'the target subscriptions, all in one transaction (a refusal half-way activates nothing); lifecycle events fire ' +
        'after commit. Optional body: `activationDate` (YYYY-MM-DD, the installation date, default today UTC) stamps ' +
        'the order\'s `activatedAt`, the `cpq.subscription.activated` event\'s `activationDate` (billing start) and the ' +
        'new assets\' `purchaseDate`; it may not be before the order date, and a day after today needs ' +
        '`allowFutureProcessingDates` in the CPQ settings. `activateSubscription: true` (new sales only, ignored for ' +
        'ARC orders) also moves the new subscription and its items from pending to active, with `activatedAt` on the ' +
        'activation date. `fulfillmentValues` (new sales only) captures device details on the new assets, keyed by ' +
        'order line id and then fulfillment-time attribute code; every new asset is checked, so a required ' +
        'fulfillment-time attribute without a value refuses the activation even without a body. ' +
        '`effectiveDate` (amend orders only, YYYY-MM-DD or null) replaces the date chosen on the quote for this activation, ' +
        'so a date that went stale can be fixed without re-quoting: it is stored on the order (`arcEffectiveDate`) in the ' +
        'activation transaction, null clears it (the amendment takes effect on the activation day), omitted keeps the ' +
        'order\'s date; sent with a non-null value for another order type it is a 400. ' +
        'An amend order with an effective date (chosen on the quote or sent here) records it as the change log\'s `effectiveAt` and the ' +
        '`cpq.subscription.amended` event\'s `effectiveDate`; it is checked again here: not before today (or a later ' +
        'activation date), not after today without `allowFutureProcessingDates`, not before a target subscription\'s start. ' +
        'Every change log the activation writes records the authenticated user (`performedByUserId`) and `performedAt`. ' +
        'An empty body activates as before. Registered mutation guards run first (resource ' +
        'kind `cpq.order`, operation `update`, payload `{ action: "activate", orderId, activationDate?, effectiveDate? }`; ' +
        '`effectiveDate` is the amend effective date the activation uses, the body\'s override or the one chosen on the quote, sent for amend orders that have one). A guard that blocks returns ' +
        'its own status and body, typically 422 `{ error, code, ...details }` — add-on packages use this to enforce ' +
        'rules CPQ does not own (e.g. no activation before a date). A concurrent activation touching the same ' +
        'subscription returns 409 and the order stays retryable.',
      requestBody: { schema: cpqOrderActivateSchema },
      responses: [{ status: 200, description: 'Activated order' }],
      errors: [
        cpqErrorDoc(400, 'Validation error (also `effectiveDate` on an order that is not an amendment), invalid JSON, or no organization selected'),
        cpqErrorDoc(401, 'Unauthorized'),
        cpqErrorDoc(404, 'Order not found'),
        cpqErrorDoc(409, 'Order cannot be activated in its status, or concurrent modification detected'),
        cpqErrorDoc(422, 'A device detail is refused, nothing is activated (`{ error, code, params }`): `cpq.asset.fulfillment_value_required` (`params: { attributeKey, attributeName, assetName, orderLineId }`), `cpq.asset.fulfillment_value_invalid` (`params.reason` `not_asset_line` with `orderLineId`, `not_fulfillment_attribute` with `attributeKey`, or `check` with the V-OFF-4 `check`, `attributeName` and `min` / `max` / `step` / `options`), or `cpq.asset.attribute_value_taken` (a unique value held by another live asset: `params: { attributeKey, attributeName, value, assetId, assetCode, assetName, subscriptionId, subscriptionCode, subscriptionName }`; the holder fields are missing when a concurrent activation claimed it first); or the amend effective date is out of range (`{ error, code: cpq.arc.effective_date_out_of_range, params: { effectiveDate, reason, processingDate?, today, subscriptionId?, subscriptionCode?, subscriptionStartDate? } }`, `reason` `before_processing_date`, `after_today` or `before_subscription_start`; nothing is activated), or the activation date is out of range (`{ error, code: cpq.order.activation_date_out_of_range, params: { activationDate, orderDate, today, reason } }`, `reason` `before_order_date` or `after_today`: before the order date, or after today while future processing dates are off; nothing is activated), or a line carries a charge that could not be priced (`PRICING_UNAVAILABLE`, with the next step as English `message` and code `hint: cancel_order`, and V-LINE-2 `errors` `{ lineId, code: V-LINE-2, chargeCode, chargeName, message }`: its pricing table is missing, inactive or deleted), or blocked by a mutation guard (body passed through from the guard: `error`, usually `code` and details)'),
        cpqErrorDoc(500, 'Internal error'),
      ],
    },
  },
}
