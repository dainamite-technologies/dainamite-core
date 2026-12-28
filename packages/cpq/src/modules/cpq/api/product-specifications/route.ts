import { NextResponse } from 'next/server'
import { z } from 'zod'
import { cpqContextError, resolveCpqRouteContext } from '../context'
import { CpqProductSpecification, CpqProductAttribute, CpqProductOffering, CpqProductRelationship, CpqBundleSlot } from '../../data/entities'
import { cpqProductSpecificationCreateSchema, cpqProductSpecificationUpdateSchema } from '../../data/validators'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { buildCpqCommandContext, commandErrorResponse, resolveCommandBus } from '../_helpers/commandContext'
import { catalogRuleErrorDoc, catalogRuleErrorResponse } from '../_helpers/catalogRuleErrors'
import type { DefaultCpqCatalogRulesService } from '../../services/cpqCatalogRulesService'
import { cpqErrorDoc, cpqPaginationQuery, cpqSortDirQuery, cpqDeleteByIdBody, cpqSuccessResponseSchema, CPQ_CRUD_WRITE_ERRORS } from '../_helpers/quoteRouteOpenApi'
import { readTargetId } from '../_helpers/requestId'
import { anyOf, enumLabels, searchAlternatives, type SearchColumns } from '../../lib/listSearch'
import { cleanSearchTerm } from '../../lib/searchTerm'

/** The columns of the specifications list, for `?search=`. */
const SPECIFICATION_SEARCH_COLUMNS: SearchColumns = {
  text: ['code', 'name', 'description'],
  ids: ['id'],
  versions: ['version'],
  labels: [
    // A checkbox without a word. Only its empty state is searched: "active" would match nearly every row.
    { field: 'isActive', options: [[false, 'cpq.common.inactive', 'Inactive']] },
    { field: 'lifecycleStatus', options: enumLabels('cpq.specifications.lifecycle', ['draft', 'active', 'deprecated']) },
    { field: 'specType', options: [['bundle', 'cpq.specifications.list.tag.bundle', 'bundle']] },
    { field: 'isAssetizable', options: [[true, 'cpq.specifications.list.tag.asset', 'asset']] },
  ],
}

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['cpq.specifications.view'] },
  POST: { requireAuth: true, requireFeatures: ['cpq.specifications.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['cpq.specifications.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['cpq.specifications.manage'] },
}

export async function GET(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const url = new URL(req.url)
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId, deletedAt: null }

    // Detail view — load spec with related entities
    const id = url.searchParams.get('id')
    if (id) {
      const spec = await ctx.em.findOne(CpqProductSpecification, { id, ...scope })
      if (!spec) return NextResponse.json({ error: 'Not found' }, { status: 404 })

      const [attributes, offerings, relationships, bundleSlots] = await Promise.all([
        ctx.em.find(CpqProductAttribute, { specId: spec.id, ...scope }, { orderBy: { sortOrder: 'asc' } }),
        ctx.em.find(CpqProductOffering, { specId: spec.id, ...scope }, { orderBy: { createdAt: 'asc' } }),
        ctx.em.find(CpqProductRelationship, {
          $or: [{ sourceSpecId: spec.id }, { targetSpecId: spec.id }],
          ...scope,
        }),
        spec.specType === 'bundle'
          ? ctx.em.find(CpqBundleSlot, { specId: spec.id, ...scope }, { orderBy: { sortOrder: 'asc' } })
          : Promise.resolve([]),
      ])

      // Resolve target specs for slots
      let slotsWithTargetSpec: Array<Record<string, unknown>> = []
      if (bundleSlots.length > 0) {
        const targetSpecIds = [...new Set(bundleSlots.map((s) => s.targetSpecId))]
        const targetSpecs = await ctx.em.find(CpqProductSpecification, { id: { $in: targetSpecIds }, ...scope })
        const specMap = new Map(targetSpecs.map((s) => [s.id, s]))
        slotsWithTargetSpec = bundleSlots.map((s) => {
          const ts = specMap.get(s.targetSpecId)
          return {
            id: s.id,
            componentGroup: s.componentGroup,
            name: s.name,
            description: s.description,
            targetSpecId: s.targetSpecId,
            targetSpec: ts ? { id: ts.id, code: ts.code, name: ts.name, specType: ts.specType } : null,
            cardinalityMin: s.cardinalityMin,
            cardinalityMax: s.cardinalityMax,
            sortOrder: s.sortOrder,
            isActive: s.isActive,
          }
        })
      }

      return NextResponse.json({
        id: spec.id,
        productId: spec.productId,
        code: spec.code,
        name: spec.name,
        description: spec.description,
        specType: spec.specType,
        isAssetizable: spec.isAssetizable,
        defaultOfferingSellable: spec.defaultOfferingSellable,
        lifecycleStatus: spec.lifecycleStatus,
        version: spec.version,
        effectiveFrom: spec.effectiveFrom,
        effectiveTo: spec.effectiveTo,
        metadata: spec.metadata,
        isActive: spec.isActive,
        createdAt: spec.createdAt,
        updatedAt: spec.updatedAt,
        attributes: attributes.map((a) => ({
          id: a.id,
          code: a.code,
          name: a.name,
          attributeType: a.attributeType,
          resolutionTime: a.resolutionTime,
          options: a.options,
          constraints: a.constraints,
          referenceEntity: a.referenceEntity,
          referenceFilter: a.referenceFilter,
          dependsOn: a.dependsOn,
          defaultValue: a.defaultValue,
          helpText: a.helpText,
          sortOrder: a.sortOrder,
          isRequired: a.isRequired,
          isUnique: a.isUnique,
          isSearchable: a.isSearchable,
          isActive: a.isActive,
        })),
        offerings: offerings.map((o) => ({
          id: o.id,
          code: o.code,
          name: o.name,
          offeringType: o.offeringType,
          designTimeValues: o.designTimeValues,
          lifecycleStatus: o.lifecycleStatus,
          isSellable: o.isSellable,
          isActive: o.isActive,
        })),
        relationships: relationships.map((r) => ({
          id: r.id,
          sourceSpecId: r.sourceSpecId,
          targetSpecId: r.targetSpecId,
          relationshipType: r.relationshipType,
          cardinalityMin: r.cardinalityMin,
          cardinalityMax: r.cardinalityMax,
          condition: r.condition,
          isActive: r.isActive,
        })),
        ...(spec.specType === 'bundle' ? { slots: slotsWithTargetSpec } : {}),
      })
    }

    // List view
    const page = Math.max(1, Number(url.searchParams.get('page') ?? '1'))
    const pageSize = Math.min(100, Math.max(1, Number(url.searchParams.get('pageSize') ?? '50')))

    const filters: Record<string, unknown> = { ...scope }
    const productId = url.searchParams.get('productId')
    if (productId) filters.productId = productId
    const lifecycleStatus = url.searchParams.get('lifecycleStatus')
    if (lifecycleStatus) filters.lifecycleStatus = lifecycleStatus
    const code = url.searchParams.get('code')
    if (code) filters.code = code
    const specType = url.searchParams.get('specType')
    if (specType) filters.specType = specType
    const isActiveParam = url.searchParams.get('isActive')
    if (isActiveParam === 'true') filters.isActive = true
    else if (isActiveParam === 'false') filters.isActive = false
    const isAssetizableParam = url.searchParams.get('isAssetizable')
    if (isAssetizableParam === 'true') filters.isAssetizable = true
    else if (isAssetizableParam === 'false') filters.isAssetizable = false

    // Any column of the list.
    const search = cleanSearchTerm(url.searchParams.get('search'))
    if (search) Object.assign(filters, anyOf(await searchAlternatives(search, SPECIFICATION_SEARCH_COLUMNS)))

    // Configurable sort
    const ALLOWED_SORT_FIELDS = ['createdAt', 'updatedAt', 'code', 'name', 'lifecycleStatus', 'specType', 'version'] as const
    const sortFieldParam = url.searchParams.get('sortField') ?? ''
    const sortField = (ALLOWED_SORT_FIELDS as readonly string[]).includes(sortFieldParam)
      ? (sortFieldParam as (typeof ALLOWED_SORT_FIELDS)[number])
      : 'createdAt'
    const sortDir = url.searchParams.get('sortDir') === 'asc' ? 'asc' : 'desc'

    const [items, total] = await ctx.em.findAndCount(CpqProductSpecification, filters, {
      limit: pageSize,
      offset: (page - 1) * pageSize,
      orderBy: { [sortField]: sortDir },
    })

    return NextResponse.json({
      items: items.map((item) => ({
        id: item.id,
        productId: item.productId,
        code: item.code,
        name: item.name,
        description: item.description,
        specType: item.specType,
        isAssetizable: item.isAssetizable,
        defaultOfferingSellable: item.defaultOfferingSellable,
        lifecycleStatus: item.lifecycleStatus,
        version: item.version,
        effectiveFrom: item.effectiveFrom,
        effectiveTo: item.effectiveTo,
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
    console.error('[cpq/product-specifications.GET]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

export async function POST(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const body = cpqProductSpecificationCreateSchema.parse(await req.json())
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId }

    let productId = body.productId
    if (!productId) {
      // Auto-create or reuse a CatalogProduct from the specification properties
      const { CatalogProduct } = await import('@open-mercato/core/modules/catalog/data/entities')
      const handle = body.code.toLowerCase().replace(/[^a-z0-9_-]/g, '-')
      const sku = body.code.toUpperCase().replace(/[^A-Z0-9_-]/g, '-')

      // Check if a product with this handle or SKU already exists
      const existing = await ctx.em.findOne(CatalogProduct, {
        ...scope,
        $or: [{ handle }, { sku }],
        deletedAt: null,
      })

      if (existing) {
        productId = existing.id
      } else {
        // The catalog product belongs to the catalog module, so it is created
        // through its `catalog.products.create` command (catalog events, audit
        // log, undo, search/index side effects). That command commits in its
        // own transaction, before the specification below is flushed. If the
        // specification flush then fails, the product stays; a retried POST
        // finds it by handle or SKU above and reuses it, so no duplicate.
        const { result } = await resolveCommandBus(ctx).execute<Record<string, unknown>, { productId: string }>(
          'catalog.products.create',
          {
            input: {
              ...scope,
              title: body.name,
              sku,
              handle,
              ...(body.description ? { description: body.description } : {}),
              productType: 'configurable',
              isConfigurable: true,
              isActive: true,
            },
            ctx: buildCpqCommandContext(ctx, req),
          },
        )
        if (!result?.productId) throw new Error('catalog.products.create did not return a product id')
        productId = result.productId
      }
    }

    const entity = ctx.em.create(CpqProductSpecification, { ...body, productId, ...scope })
    await ctx.em.flush()

    return NextResponse.json(
      {
        id: entity.id,
        productId: entity.productId,
        code: entity.code,
        name: entity.name,
        description: entity.description,
        specType: entity.specType,
        isAssetizable: entity.isAssetizable,
        defaultOfferingSellable: entity.defaultOfferingSellable,
        lifecycleStatus: entity.lifecycleStatus,
        version: entity.version,
        effectiveFrom: entity.effectiveFrom,
        effectiveTo: entity.effectiveTo,
        metadata: entity.metadata,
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
    const commandError = commandErrorResponse(err)
    if (commandError) return commandError
    console.error('[cpq/product-specifications.POST]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

export async function PUT(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const body = cpqProductSpecificationUpdateSchema.parse(await req.json())
    const { id, ...updates } = body
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId, deletedAt: null }

    const entity = await ctx.em.findOne(CpqProductSpecification, { id, ...scope })
    if (!entity) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    // XD-223 V-SPEC-5: specType is fixed once offerings or slots (own or targeting it) exist. The
    // detail page resends the stored type, so only a different value counts.
    if (updates.specType !== undefined && updates.specType !== entity.specType) {
      const catalogRules = ctx.container.resolve('cpqCatalogRulesService') as DefaultCpqCatalogRulesService
      await catalogRules.assertSpecTypeChangeAllowed({ specId: entity.id, organizationId: ctx.organizationId, tenantId: ctx.tenantId })
    }

    ctx.em.assign(entity, updates)
    await ctx.em.flush()

    return NextResponse.json({
      id: entity.id,
      productId: entity.productId,
      code: entity.code,
      name: entity.name,
      description: entity.description,
      specType: entity.specType,
      isAssetizable: entity.isAssetizable,
      defaultOfferingSellable: entity.defaultOfferingSellable,
      lifecycleStatus: entity.lifecycleStatus,
      version: entity.version,
      effectiveFrom: entity.effectiveFrom,
      effectiveTo: entity.effectiveTo,
      metadata: entity.metadata,
      isActive: entity.isActive,
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt,
    })
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: 'Validation error', details: err.issues }, { status: 400 })
    }
    const ruleError = catalogRuleErrorResponse(err)
    if (ruleError) return ruleError
    console.error('[cpq/product-specifications.PUT]', err)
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
    const entity = await ctx.em.findOne(CpqProductSpecification, { id, ...scope })
    if (!entity) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    // XD-187: a specification in use (offerings, own or targeting bundle slots, active inventory) stays.
    const catalogRules = ctx.container.resolve('cpqCatalogRulesService') as DefaultCpqCatalogRulesService
    await catalogRules.assertSpecificationCanBeDeleted({ specId: entity.id, organizationId: ctx.organizationId, tenantId: ctx.tenantId })

    entity.deletedAt = new Date()
    await ctx.em.flush()

    return NextResponse.json({ success: true })
  } catch (err) {
    const ruleError = catalogRuleErrorResponse(err)
    if (ruleError) return ruleError
    console.error('[cpq/product-specifications.DELETE]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'CPQ Products',
  summary: 'CPQ product specifications',
  methods: {
    GET: {
      summary: 'List CPQ product specifications, or get one by id with its related records',
      description:
        'With `id` returns the specification plus its attributes, offerings, relationships and (for bundles) slots with their target specifications. Otherwise a paged list; `search` matches code, name or description.',
      query: cpqPaginationQuery.extend({
        id: z.string().uuid().optional(),
        productId: z.string().uuid().optional(),
        lifecycleStatus: z.enum(['draft', 'active', 'deprecated']).optional(),
        code: z.string().optional(),
        specType: z.enum(['simple', 'bundle']).optional(),
        isActive: z.enum(['true', 'false']).optional(),
        isAssetizable: z.enum(['true', 'false']).optional(),
        search: z.string().optional(),
        sortField: z.enum(['createdAt', 'updatedAt', 'code', 'name', 'lifecycleStatus', 'specType', 'version']).optional(),
        sortDir: cpqSortDirQuery,
      }),
      responses: [{ status: 200, description: 'Specification detail, or paged list of specifications' }],
      errors: [cpqErrorDoc(404, 'Specification not found'), cpqErrorDoc(500, 'Internal error')],
    },
    POST: {
      summary: 'Create a CPQ product specification',
      description:
        'When `productId` is omitted, a configurable catalog product is reused (matched by handle or SKU derived from `code`) or created.',
      requestBody: { schema: cpqProductSpecificationCreateSchema },
      responses: [{ status: 201, description: 'Created specification' }],
      errors: CPQ_CRUD_WRITE_ERRORS,
    },
    PUT: {
      summary: 'Update a CPQ product specification',
      description: '`specType` cannot change once the specification has offerings or bundle slots, or is the target of a slot of another bundle (V-SPEC-5, XD-223). Sending the stored `specType` again is not a change.',
      requestBody: { schema: cpqProductSpecificationUpdateSchema },
      responses: [{ status: 200, description: 'Updated specification' }],
      errors: [
        catalogRuleErrorDoc(400, 'Validation error, missing id, or V-SPEC-5 (`specType` change on a specification in use); the rule body carries `code` and `params` with the counts and the names (at most 10 each) of the offerings, own slots and bundles that block the change'),
        cpqErrorDoc(404, 'Record not found'),
        cpqErrorDoc(500, 'Internal error'),
      ],
    },
    DELETE: {
      summary: 'Soft-delete a CPQ product specification',
      description:
        'Refused with 400 `SPEC_IN_USE` (XD-187) while the specification has live offerings, live bundle slots of its own, live slots of other bundles that target it (active or not), or active inventory (subscription items that have not ended, live assets) built on it. Remove the offerings and slots first.',
      requestBody: { schema: cpqDeleteByIdBody },
      responses: [{ status: 200, description: 'Deleted', schema: cpqSuccessResponseSchema }],
      errors: [
        catalogRuleErrorDoc(400, 'Missing or invalid id, or `SPEC_IN_USE` with `params`: `offeringCount`, `slotCount`, `targetingSlotCount`, `inventoryCount` and the names (at most 10 each, by name) of the offerings, own slots and bundles that target it'),
        cpqErrorDoc(404, 'Record not found'),
        cpqErrorDoc(500, 'Internal error'),
      ],
    },
  },
}
