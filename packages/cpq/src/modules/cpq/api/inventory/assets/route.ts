import { NextResponse } from 'next/server'
import { handleArcError } from '../../_helpers/handleArcError'
import { z } from 'zod'
import { cpqContextError, resolveCpqRouteContext } from '../../context'
import {
  cpqInventoryAssetCreateSchema,
  cpqInventoryAssetUpdateSchema,
} from '../../../data/validators'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { cpqErrorDoc, cpqPaginationQuery, cpqSortDirQuery, cpqDeleteByIdBody, cpqSuccessResponseSchema } from '../../_helpers/quoteRouteOpenApi'
import { readTargetId } from '../../_helpers/requestId'
import { catalogRuleErrorDoc, catalogRuleErrorResponse } from '../../_helpers/catalogRuleErrors'
import { resolveAuditActor } from '../../../lib/auditActor'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['cpq.inventory.view'] },
  POST: { requireAuth: true, requireFeatures: ['cpq.inventory.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['cpq.inventory.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['cpq.inventory.manage'] },
}

export async function GET(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const url = new URL(req.url)
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId }
    const service = ctx.container.resolve('cpqInventoryService') as any

    const id = url.searchParams.get('id')
    if (id) {
      const result = await service.getAsset(id, scope)
      // Display name of the customer (person or company), so readers (detail page, AI tools) never show the id.
      const customer = await service.resolveCustomer(result?.customerId, scope)
      // Internal source quote (spec 2026-12-15, C1): the page hides its link.
      const sourceQuoteInternal = await service.isInternalQuote(result?.sourceQuoteId, scope)
      return NextResponse.json({ ...result, customerName: customer?.name ?? null, customerKind: customer?.kind ?? null, sourceQuoteInternal })
    }

    const filters: Record<string, unknown> = {}
    const customerId = url.searchParams.get('customerId')
    if (customerId) filters.customerId = customerId
    const status = url.searchParams.get('status')
    if (status) filters.status = status
    const assetType = url.searchParams.get('assetType')
    if (assetType) filters.assetType = assetType
    const productId = url.searchParams.get('productId')
    if (productId) filters.productId = productId
    const subscriptionId = url.searchParams.get('subscriptionId')
    if (subscriptionId) filters.subscriptionId = subscriptionId
    const subscriptionItemId = url.searchParams.get('subscriptionItemId')
    if (subscriptionItemId) filters.subscriptionItemId = subscriptionItemId
    const search = url.searchParams.get('search')
    if (search) filters.search = search
    // Spec 2026-12-10 UC-C2: find a device by a searchable fulfillment value (serial).
    const attributeKey = url.searchParams.get('attributeKey')
    if (attributeKey) filters.attributeKey = attributeKey
    const attributeValue = url.searchParams.get('attributeValue')
    if (attributeValue) filters.attributeValue = attributeValue

    const ALLOWED_SORT_FIELDS = ['createdAt', 'updatedAt', 'code', 'name', 'status', 'assetType', 'purchasePrice'] as const
    const sortFieldParam = url.searchParams.get('sortField') ?? ''
    if ((ALLOWED_SORT_FIELDS as readonly string[]).includes(sortFieldParam)) {
      filters.sortField = sortFieldParam
    }
    filters.sortDir = url.searchParams.get('sortDir') === 'asc' ? 'asc' : 'desc'

    filters.page = Math.max(1, Number(url.searchParams.get('page') ?? '1'))
    filters.pageSize = Math.min(100, Math.max(1, Number(url.searchParams.get('pageSize') ?? '50')))

    const result = await service.listAssets(filters, scope)
    return NextResponse.json(result)
  } catch (err) {
    return handleArcError(err, 'cpq/inventory/assets.GET')
  }
}

export async function POST(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const body = cpqInventoryAssetCreateSchema.parse(await req.json())
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId }
    const service = ctx.container.resolve('cpqInventoryService') as any

    const result = await service.createAsset(body, scope)
    return NextResponse.json(result, { status: 201 })
  } catch (err) {
    return handleArcError(err, 'cpq/inventory/assets.POST')
  }
}

export async function PUT(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const body = cpqInventoryAssetUpdateSchema.parse(await req.json())
    const { id, ...updates } = body
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId }
    const service = ctx.container.resolve('cpqInventoryService') as any

    const result = await service.updateAsset(id, updates, scope, { performedByUserId: resolveAuditActor(ctx.auth) })
    return NextResponse.json(result)
  } catch (err) {
    // UC-C2 refusals keep their code and params (before handleArcError, which would drop them).
    return catalogRuleErrorResponse(err) ?? handleArcError(err, 'cpq/inventory/assets.PUT')
  }
}

export async function DELETE(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const id = await readTargetId(req)
    if (!id) return NextResponse.json({ error: 'Missing or invalid id' }, { status: 400 })

    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId }
    const service = ctx.container.resolve('cpqInventoryService') as any

    await service.deleteAsset(id, scope)
    return NextResponse.json({ success: true })
  } catch (err) {
    return handleArcError(err, 'cpq/inventory/assets.DELETE')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'CPQ Inventory',
  summary: 'CPQ inventory assets',
  methods: {
    GET: {
      summary: 'List customer assets in CPQ inventory, or get one by id',
      description:
        'With `id` returns a single asset with `customerName` (the customer\'s display name, a person or a company; null when ' +
        'it cannot be read), `customerKind` (`person` or `company`) and `sourceQuoteInternal` (true when the source quote is internal, ' +
        'created by an order-entry flow); otherwise a paged list. `search` matches the code or name (contains) and the ' +
        'current value of any searchable fulfillment-time attribute (exact, case-insensitive), so a device serial finds ' +
        'its asset. `attributeValue` (exact, case-insensitive) and `attributeKey` (attribute code) filter by a ' +
        'searchable fulfillment-time value; `attributeKey` alone keeps assets that have a value for it.',
      query: cpqPaginationQuery.extend({
        id: z.string().uuid().optional(),
        customerId: z.string().uuid().optional(),
        status: z.string().optional(),
        assetType: z.string().optional(),
        productId: z.string().uuid().optional(),
        subscriptionId: z.string().uuid().optional(),
        subscriptionItemId: z.string().uuid().optional(),
        search: z.string().optional(),
        attributeKey: z.string().optional(),
        attributeValue: z.string().optional(),
        sortField: z.enum(['createdAt', 'updatedAt', 'code', 'name', 'status', 'assetType', 'purchasePrice']).optional(),
        sortDir: cpqSortDirQuery,
      }),
      responses: [{ status: 200, description: 'Asset, or paged list of assets' }],
      errors: [cpqErrorDoc(404, 'Asset not found'), cpqErrorDoc(500, 'Internal error')],
    },
    POST: {
      summary: 'Create an asset in CPQ inventory',
      requestBody: { schema: cpqInventoryAssetCreateSchema },
      responses: [{ status: 201, description: 'Created asset' }],
      errors: [
        cpqErrorDoc(400, 'Validation error'),
        cpqErrorDoc(404, 'Linked subscription or item not found'), cpqErrorDoc(500, 'Internal error'),
      ],
    },
    PUT: {
      summary: 'Update an asset in CPQ inventory',
      description:
        'Status changes go through `POST /api/cpq/inventory/assets/status`. `configuration` is a patch of ' +
        'fulfillment-time values (device details such as a serial, spec 2026-12-10 UC-C2): only keys of the ' +
        'fulfillment-time attributes of the asset\'s specification, null or an empty string clears a value, and the ' +
        'other fields and the patch commit together. Each change writes a `fulfillment` entry in the change log of ' +
        'the asset\'s subscription.',
      requestBody: { schema: cpqInventoryAssetUpdateSchema },
      responses: [{ status: 200, description: 'Updated asset' }],
      errors: [
        cpqErrorDoc(400, 'Validation error'),
        cpqErrorDoc(404, 'Asset not found'),
        catalogRuleErrorDoc(422, 'A device detail is refused and nothing is saved: `cpq.asset.fulfillment_value_invalid` (`params.reason` `not_fulfillment_attribute` or `check`), `cpq.asset.fulfillment_value_required` (a required value cleared) or `cpq.asset.attribute_value_taken` (a unique value held by another live asset, naming it and its subscription)'),
        cpqErrorDoc(500, 'Internal error'),
      ],
    },
    DELETE: {
      summary: 'Delete an asset from CPQ inventory',
      requestBody: { schema: cpqDeleteByIdBody },
      responses: [{ status: 200, description: 'Deleted', schema: cpqSuccessResponseSchema }],
      errors: [
        cpqErrorDoc(400, 'Missing or invalid id'),
        cpqErrorDoc(404, 'Asset not found'), cpqErrorDoc(500, 'Internal error'),
      ],
    },
  },
}
