import { NextResponse } from 'next/server'
import { z } from 'zod'
import { cpqContextError, resolveCpqRouteContext } from '../context'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CpqPricingTable, CpqProductCharge, CpqProductOffering, CpqProductSpecification } from '../../data/entities'
import { CHARGE_BILLING_PERIOD_LIMIT_MESSAGE, cpqProductChargeCreateSchema, cpqProductChargeUpdateSchema } from '../../data/validators'
import { isSupportedBillingPeriod } from '../../lib/chargeBillingPeriod'
import { normalizeChargePricing } from '../../data/charge-pricing'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { cpqErrorDoc, cpqPaginationQuery, cpqDeleteByIdBody, cpqSuccessResponseSchema, CPQ_CRUD_BY_ID_ERRORS } from '../_helpers/quoteRouteOpenApi'
import { readTargetId } from '../_helpers/requestId'

const V_CHG_4_MESSAGE = 'V-CHG-4: pricing table not found or deleted'

/**
 * V-CHG-4: a charge may only be saved with a pricing table that exists in this
 * tenant and is not soft-deleted. An inactive table is accepted (it can be
 * re-activated); the price engine skips it until then (G-PT-7).
 */
async function pricingTableReferenceError(
  em: EntityManager,
  pricingTableId: string | null | undefined,
  scope: { organizationId: string; tenantId: string },
): Promise<NextResponse | null> {
  if (!pricingTableId) return null
  const table = await em.findOne(CpqPricingTable, { id: pricingTableId, ...scope, deletedAt: null })
  return table ? null : NextResponse.json({ error: V_CHG_4_MESSAGE }, { status: 400 })
}

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['cpq.products.view'] },
  POST: { requireAuth: true, requireFeatures: ['cpq.products.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['cpq.products.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['cpq.products.manage'] },
}

export async function GET(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const url = new URL(req.url)
    const page = Math.max(1, Number(url.searchParams.get('page') ?? '1'))
    const pageSize = Math.min(100, Math.max(1, Number(url.searchParams.get('pageSize') ?? '50')))
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId, deletedAt: null }

    const filters: Record<string, unknown> = { ...scope }

    const productId = url.searchParams.get('productId')
    if (productId) filters.productId = productId
    const offeringId = url.searchParams.get('offeringId')
    if (offeringId) filters.offeringId = offeringId

    const [items, total] = await ctx.em.findAndCount(CpqProductCharge, filters, {
      limit: pageSize,
      offset: (page - 1) * pageSize,
      orderBy: { sortOrder: 'asc' },
    })

    return NextResponse.json({
      items: items.map((item) => ({
        id: item.id,
        productId: item.productId,
        offeringId: item.offeringId,
        code: item.code,
        name: item.name,
        description: item.description,
        chargeType: item.chargeType,
        chargeModel: item.chargeModel,
        pricingMethod: item.pricingMethod,
        pricingTableId: item.pricingTableId,
        priceColumnKey: item.priceColumnKey,
        fixedPrice: item.fixedPrice,
        currencyCode: item.currencyCode,
        quantityAttributeCode: item.quantityAttributeCode,
        billingPeriodUnit: item.billingPeriodUnit,
        billingPeriodInterval: item.billingPeriodInterval,
        applicabilityCondition: item.applicabilityCondition,
        sortOrder: item.sortOrder,
        isActive: item.isActive,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      })),
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    })
  } catch (err) {
    console.error('[cpq/product-charges.GET]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

export async function POST(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const body = cpqProductChargeCreateSchema.parse(await req.json())
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId }

    // Resolve productId from offering if not provided
    let productId = body.productId
    if (!productId && body.offeringId) {
      const offering = await ctx.em.findOne(CpqProductOffering, { id: body.offeringId, ...scope, deletedAt: null })
      if (offering) {
        const spec = await ctx.em.findOne(CpqProductSpecification, { id: offering.specId, ...scope, deletedAt: null })
        if (spec) productId = spec.productId
      }
    }
    if (!productId) {
      return NextResponse.json({ error: 'productId or offeringId with valid offering required' }, { status: 400 })
    }

    const tableError = await pricingTableReferenceError(ctx.em, body.pricingTableId, scope)
    if (tableError) return tableError

    // Persist the canonical split shape regardless of whether the client sent
    // the new fields or a legacy combined pricingMethod.
    const { model, source } = normalizeChargePricing(body)
    const entity = ctx.em.create(CpqProductCharge, { ...body, chargeModel: model, pricingMethod: source, productId, ...scope })
    await ctx.em.flush()

    return NextResponse.json(
      {
        id: entity.id,
        productId: entity.productId,
        code: entity.code,
        name: entity.name,
        chargeType: entity.chargeType,
        chargeModel: entity.chargeModel,
        pricingMethod: entity.pricingMethod,
        pricingTableId: entity.pricingTableId,
        priceColumnKey: entity.priceColumnKey,
        quantityAttributeCode: entity.quantityAttributeCode,
        billingPeriodUnit: entity.billingPeriodUnit,
        billingPeriodInterval: entity.billingPeriodInterval,
        applicabilityCondition: entity.applicabilityCondition,
        sortOrder: entity.sortOrder,
        isActive: entity.isActive,
        createdAt: entity.createdAt,
        updatedAt: entity.updatedAt,
      },
      { status: 201 },
    )
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: 'Validation error', details: err.issues }, { status: 400 })
    }
    console.error('[cpq/product-charges.POST]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

export async function PUT(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const body = cpqProductChargeUpdateSchema.parse(await req.json())
    const { id, ...updates } = body
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId, deletedAt: null }

    const entity = await ctx.em.findOne(CpqProductCharge, { id, ...scope })
    if (!entity) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    // Re-derive the canonical split shape when pricing fields are being changed,
    // and clear the opposite axis' fields so a partial PATCH can't leave a
    // stale pricingTableId on a fixed charge (or a stale fixedPrice on a table
    // charge) that the patch-only validator never sees.
    const normalizedUpdates =
      updates.pricingMethod !== undefined || updates.chargeModel !== undefined
        ? (() => {
            const { model, source } = normalizeChargePricing({ ...entity, ...updates })
            const sideCleared = source === 'fixed'
              ? { pricingTableId: null, priceColumnKey: null }
              : { fixedPrice: null }
            return { ...updates, chargeModel: model, pricingMethod: source, ...sideCleared }
          })()
        : updates
    // V-CHG-2: a charge that stops being recurring falls back to every 1 month
    // (a one-time or usage price has no billing period).
    const nextChargeType = updates.chargeType ?? entity.chargeType
    const periodUpdates = nextChargeType !== 'mrc'
      ? { billingPeriodUnit: 'month', billingPeriodInterval: 1 }
      : {}
    // V-CHG-3 on the result: a partial update (only the interval, or only the
    // unit) is checked against the stored charge it lands on. An update that
    // leaves the period alone keeps an older charge editable.
    const touchesPeriod = updates.billingPeriodUnit !== undefined || updates.billingPeriodInterval !== undefined
    const nextPeriod = { ...entity, ...normalizedUpdates, ...periodUpdates }
    if (touchesPeriod && !isSupportedBillingPeriod({ unit: nextPeriod.billingPeriodUnit, interval: nextPeriod.billingPeriodInterval })) {
      return NextResponse.json({
        error: 'Validation error',
        details: [{ code: 'custom', path: ['billingPeriodInterval'], message: CHARGE_BILLING_PERIOD_LIMIT_MESSAGE }],
      }, { status: 400 })
    }
    // Only a pricingTableId that changes is checked. The backoffice form
    // resends the whole charge, so a charge whose table was deleted can still
    // be renamed or deactivated; it stays unpriceable (V-LINE-2) until a live
    // table is picked.
    if (normalizedUpdates.pricingTableId !== entity.pricingTableId) {
      const tableError = await pricingTableReferenceError(ctx.em, normalizedUpdates.pricingTableId, {
        organizationId: ctx.organizationId,
        tenantId: ctx.tenantId,
      })
      if (tableError) return tableError
    }
    ctx.em.assign(entity, { ...normalizedUpdates, ...periodUpdates })
    await ctx.em.flush()

    return NextResponse.json({
      id: entity.id,
      productId: entity.productId,
      code: entity.code,
      name: entity.name,
      chargeType: entity.chargeType,
      chargeModel: entity.chargeModel,
      pricingMethod: entity.pricingMethod,
      pricingTableId: entity.pricingTableId,
      priceColumnKey: entity.priceColumnKey,
      quantityAttributeCode: entity.quantityAttributeCode,
      billingPeriodUnit: entity.billingPeriodUnit,
      billingPeriodInterval: entity.billingPeriodInterval,
      applicabilityCondition: entity.applicabilityCondition,
      sortOrder: entity.sortOrder,
      isActive: entity.isActive,
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt,
    })
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: 'Validation error', details: err.issues }, { status: 400 })
    }
    console.error('[cpq/product-charges.PUT]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

export async function DELETE(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const id = await readTargetId(req)
    if (!id) return NextResponse.json({ error: 'Missing or invalid id' }, { status: 400 })

    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId, deletedAt: null }
    const entity = await ctx.em.findOne(CpqProductCharge, { id, ...scope })
    if (!entity) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    entity.deletedAt = new Date()
    await ctx.em.flush()

    return NextResponse.json({ success: true })
  } catch (err) {
    console.error('[cpq/product-charges.DELETE]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'CPQ Products',
  summary: 'CPQ product charges',
  methods: {
    GET: {
      summary: 'List the charges (price components) of a product or offering',
      description: 'Ordered by sortOrder. A charge is priced either from a fixed price or from a pricing table column. `billingPeriodUnit` (month | year) × `billingPeriodInterval` is the period an MRC price is for (default every 1 month); MRC totals use the monthly equivalent.',
      query: cpqPaginationQuery.extend({
        productId: z.string().uuid().optional(),
        offeringId: z.string().uuid().optional(),
      }),
      responses: [{ status: 200, description: '`{ items, total, page, pageSize, totalPages }`' }],
      errors: [cpqErrorDoc(500, 'Internal error')],
    },
    POST: {
      summary: 'Create a product charge',
      description:
        "`productId` is derived from `offeringId` (via the offering's specification) when omitted. A legacy combined `pricingMethod` is normalized into `chargeModel` plus `pricingMethod` (fixed or table). `billingPeriodUnit` / `billingPeriodInterval` (default every 1 month) say which period the price is for; only an MRC charge can have a period other than every 1 month (V-CHG-2). `pricingTableId` must name a pricing table that is not soft-deleted (V-CHG-4); an inactive table is accepted.",
      requestBody: { schema: cpqProductChargeCreateSchema },
      responses: [{ status: 201, description: 'Created charge' }],
      errors: [
        cpqErrorDoc(400, 'Validation error, neither productId nor a valid offeringId given, or V-CHG-4 (pricingTableId not found or soft-deleted)'),
        cpqErrorDoc(500, 'Internal error'),
      ],
    },
    PUT: {
      summary: 'Update a product charge',
      description: 'Changing `pricingMethod` or `chargeModel` re-normalizes the charge and clears the fields of the other pricing source (fixedPrice vs pricingTableId and priceColumnKey). ' +
        'A billing period change is checked on the charge it results in (V-CHG-3, 400): up to every 24 months, 36, 48 or 60 months, or up to every 5 years, also when only the unit or only the interval is sent. A `pricingTableId` that differs from the stored one must name a pricing table that is not soft-deleted (V-CHG-4); an inactive table is accepted. Resending the stored id is not checked.',
      requestBody: { schema: cpqProductChargeUpdateSchema },
      responses: [{ status: 200, description: 'Updated charge' }],
      errors: [
        cpqErrorDoc(400, 'Validation error, missing id, or V-CHG-4 (pricingTableId not found or soft-deleted)'),
        cpqErrorDoc(404, 'Record not found'),
        cpqErrorDoc(500, 'Internal error'),
      ],
    },
    DELETE: {
      summary: 'Soft-delete a product charge',
      requestBody: { schema: cpqDeleteByIdBody },
      responses: [{ status: 200, description: 'Deleted', schema: cpqSuccessResponseSchema }],
      errors: CPQ_CRUD_BY_ID_ERRORS,
    },
  },
}
