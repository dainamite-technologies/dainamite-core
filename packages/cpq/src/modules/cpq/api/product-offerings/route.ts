import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { cpqContextError, resolveCpqRouteContext } from '../context'
import { CpqProductOffering, CpqProductCharge, CpqProductSpecification, CpqOfferingComponent, CpqBundleSlot } from '../../data/entities'
import { cpqProductOfferingCreateSchema, cpqProductOfferingUpdateSchema } from '../../data/validators'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { cpqErrorDoc, cpqPaginationQuery, cpqSortDirQuery, cpqDeleteByIdBody, cpqSuccessResponseSchema } from '../_helpers/quoteRouteOpenApi'
import { catalogBusyErrorDoc, catalogRuleErrorDoc, catalogRuleErrorResponse } from '../_helpers/catalogRuleErrors'
import { CpqCatalogRuleError } from '../../services/catalogRuleError'
import { isSameJsonValue } from '../../lib/jsonEquality'
import type { DefaultCpqProductService } from '../../services/cpqProductService'
import type { DefaultCpqCatalogRulesService } from '../../services/cpqCatalogRulesService'
import type { DefaultCpqBundleService } from '../../services/cpqBundleService'
import { readTargetId } from '../_helpers/requestId'
import { anyOf, enumLabels, searchAlternatives, type SearchColumns } from '../../lib/listSearch'
import { cleanSearchTerm } from '../../lib/searchTerm'

/** The columns of the offerings list, for `?search=`. */
const OFFERING_SEARCH_COLUMNS: SearchColumns = {
  text: ['code', 'name', 'description'],
  ids: ['id'],
  labels: [
    // A checkbox without a word. Only its empty state is searched: "active" would match nearly every row.
    { field: 'isActive', options: [[false, 'cpq.common.inactive', 'Inactive']] },
    { field: 'lifecycleStatus', options: enumLabels('cpq.offerings.lifecycle', ['draft', 'active', 'deprecated']) },
    { field: 'offeringType', options: [['bundle', 'cpq.offerings.list.tag.bundle', 'bundle']] },
    { field: 'isSellable', options: [[false, 'cpq.offerings.componentOnly', 'Component only']] },
  ],
}

/** Charges one term can match. Far above a real catalog, below the bind limit of one statement. */
const CHARGE_SEARCH_LIMIT = 10_000

/** The Charges column: the type on the tag, the name and code in its popover. */
const CHARGE_SEARCH_COLUMNS: SearchColumns = {
  text: ['code', 'name'],
  labels: [{ field: 'chargeType', options: enumLabels('cpq.charges.chargeType', ['nrc', 'mrc', 'usage']) }],
}

/** V-OFF-7: the offering type must match the specification type. */
function offeringTypeMismatch(offeringType: string, specType: string): CpqCatalogRuleError {
  return new CpqCatalogRuleError(
    'V-OFF-7',
    `offeringType '${offeringType}' must match specification's specType '${specType}'`,
    400,
    undefined,
    { offeringType, specType },
  )
}

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['cpq.offerings.view'] },
  POST: { requireAuth: true, requireFeatures: ['cpq.offerings.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['cpq.offerings.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['cpq.offerings.manage'] },
}

export async function GET(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const url = new URL(req.url)
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId, deletedAt: null }

    // Detail view — load offering with spec and charges
    const id = url.searchParams.get('id')
    if (id) {
      const offering = await ctx.em.findOne(CpqProductOffering, { id, ...scope })
      if (!offering) return NextResponse.json({ error: 'Not found' }, { status: 404 })

      const [spec, charges] = await Promise.all([
        ctx.em.findOne(CpqProductSpecification, { id: offering.specId, ...scope }),
        ctx.em.find(CpqProductCharge, { offeringId: offering.id, ...scope }, { orderBy: { sortOrder: 'asc' } }),
      ])

      // Load components for bundle offerings
      let componentsData: Array<Record<string, unknown>> = []
      if (offering.offeringType === 'bundle') {
        const components = await ctx.em.find(CpqOfferingComponent, { offeringId: offering.id, ...scope }, { orderBy: { sortOrder: 'asc' } })
        if (components.length > 0) {
          const slotIds = [...new Set(components.map((c) => c.slotId))]
          const childOfferingIds = [...new Set(components.map((c) => c.childOfferingId))]
          const [slots, childOfferings] = await Promise.all([
            ctx.em.find(CpqBundleSlot, { id: { $in: slotIds }, ...scope }),
            ctx.em.find(CpqProductOffering, { id: { $in: childOfferingIds }, ...scope }),
          ])
          const slotMap = new Map(slots.map((s) => [s.id, s]))
          const offeringMap = new Map(childOfferings.map((o) => [o.id, o]))
          componentsData = components.map((c) => {
            const sl = slotMap.get(c.slotId)
            const ch = offeringMap.get(c.childOfferingId)
            return {
              id: c.id,
              slotId: c.slotId,
              slot: sl ? { id: sl.id, componentGroup: sl.componentGroup, name: sl.name, cardinalityMin: sl.cardinalityMin, cardinalityMax: sl.cardinalityMax } : null,
              childOfferingId: c.childOfferingId,
              childOffering: ch ? { id: ch.id, code: ch.code, name: ch.name, offeringType: ch.offeringType, specId: ch.specId, isSellable: ch.isSellable } : null,
              isDefault: c.isDefault,
              sortOrder: c.sortOrder,
              isActive: c.isActive,
            }
          })
        }
      }

      return NextResponse.json({
        id: offering.id,
        specId: offering.specId,
        catalogOfferId: offering.catalogOfferId,
        code: offering.code,
        name: offering.name,
        description: offering.description,
        offeringType: offering.offeringType,
        designTimeValues: offering.designTimeValues,
        lifecycleStatus: offering.lifecycleStatus,
        isSellable: offering.isSellable,
        effectiveFrom: offering.effectiveFrom,
        effectiveTo: offering.effectiveTo,
        metadata: offering.metadata,
        isActive: offering.isActive,
        createdAt: offering.createdAt,
        updatedAt: offering.updatedAt,
        specification: spec
          ? {
              id: spec.id,
              code: spec.code,
              name: spec.name,
              productId: spec.productId,
              specType: spec.specType,
              defaultOfferingSellable: spec.defaultOfferingSellable,
            }
          : null,
        charges: charges.map((c) => ({
          id: c.id,
          code: c.code,
          name: c.name,
          description: c.description,
          chargeType: c.chargeType,
          chargeModel: c.chargeModel,
          pricingMethod: c.pricingMethod,
          pricingTableId: c.pricingTableId,
          priceColumnKey: c.priceColumnKey,
          fixedPrice: c.fixedPrice,
          currencyCode: c.currencyCode,
          billingPeriodUnit: c.billingPeriodUnit,
          billingPeriodInterval: c.billingPeriodInterval,
          quantityAttributeCode: c.quantityAttributeCode,
          applicabilityCondition: c.applicabilityCondition,
          sortOrder: c.sortOrder,
          isActive: c.isActive,
        })),
        ...(offering.offeringType === 'bundle' ? { components: componentsData } : {}),
      })
    }

    // List view
    const page = Math.max(1, Number(url.searchParams.get('page') ?? '1'))
    const pageSize = Math.min(100, Math.max(1, Number(url.searchParams.get('pageSize') ?? '50')))

    const filters: Record<string, unknown> = { ...scope }
    const specId = url.searchParams.get('specId')
    if (specId) filters.specId = specId
    const lifecycleStatus = url.searchParams.get('lifecycleStatus')
    if (lifecycleStatus) filters.lifecycleStatus = lifecycleStatus
    const code = url.searchParams.get('code')
    if (code) filters.code = code
    const offeringType = url.searchParams.get('offeringType')
    if (offeringType) filters.offeringType = offeringType
    const isActiveParam = url.searchParams.get('isActive')
    if (isActiveParam === 'true') filters.isActive = true
    else if (isActiveParam === 'false') filters.isActive = false
    // #133: quote pickers pass `isSellable=true` to hide component-only offerings.
    const isSellableParam = url.searchParams.get('isSellable')
    if (isSellableParam === 'true') filters.isSellable = true
    else if (isSellableParam === 'false') filters.isSellable = false

    // Any column of the list; the charges live in their own table.
    const search = cleanSearchTerm(url.searchParams.get('search'))
    if (search) {
      const alternatives = await searchAlternatives(search, OFFERING_SEARCH_COLUMNS)
      const charges = await ctx.em.find(
        CpqProductCharge,
        { ...scope, offeringId: { $ne: null }, ...anyOf(await searchAlternatives(search, CHARGE_SEARCH_COLUMNS)) },
        { fields: ['offeringId'], orderBy: { createdAt: 'desc' }, limit: CHARGE_SEARCH_LIMIT },
      )
      const offeringIds = [...new Set(charges.map((charge) => charge.offeringId))]
      if (offeringIds.length > 0) alternatives.push({ id: { $in: offeringIds } })
      Object.assign(filters, anyOf(alternatives))
    }

    // Configurable sort
    const ALLOWED_SORT_FIELDS = ['createdAt', 'updatedAt', 'code', 'name', 'lifecycleStatus', 'offeringType'] as const
    const sortFieldParam = url.searchParams.get('sortField') ?? ''
    const sortField = (ALLOWED_SORT_FIELDS as readonly string[]).includes(sortFieldParam)
      ? (sortFieldParam as (typeof ALLOWED_SORT_FIELDS)[number])
      : 'createdAt'
    const sortDir = url.searchParams.get('sortDir') === 'asc' ? 'asc' : 'desc'

    const [items, total] = await ctx.em.findAndCount(CpqProductOffering, filters, {
      limit: pageSize,
      offset: (page - 1) * pageSize,
      orderBy: { [sortField]: sortDir },
    })

    // Batch-load charges for all visible offerings in a single query
    // (replaces an N+1 pattern where the UI fetched each offering's detail separately).
    const offeringIds = items.map((item) => item.id)
    const chargesByOffering = new Map<string, Array<Record<string, unknown>>>()
    if (offeringIds.length > 0) {
      const allCharges = await ctx.em.find(
        CpqProductCharge,
        { offeringId: { $in: offeringIds }, ...scope },
        { orderBy: { sortOrder: 'asc' } },
      )
      for (const c of allCharges) {
        if (!c.offeringId) continue
        const list = chargesByOffering.get(c.offeringId) ?? []
        list.push({
          id: c.id,
          code: c.code,
          name: c.name,
          description: c.description,
          chargeType: c.chargeType,
          chargeModel: c.chargeModel,
          pricingMethod: c.pricingMethod,
          pricingTableId: c.pricingTableId,
          priceColumnKey: c.priceColumnKey,
          fixedPrice: c.fixedPrice,
          currencyCode: c.currencyCode,
          billingPeriodUnit: c.billingPeriodUnit,
          billingPeriodInterval: c.billingPeriodInterval,
          quantityAttributeCode: c.quantityAttributeCode,
          applicabilityCondition: c.applicabilityCondition,
          sortOrder: c.sortOrder,
          isActive: c.isActive,
        })
        chargesByOffering.set(c.offeringId, list)
      }
    }

    return NextResponse.json({
      items: items.map((item) => ({
        id: item.id,
        specId: item.specId,
        catalogOfferId: item.catalogOfferId,
        code: item.code,
        name: item.name,
        description: item.description,
        offeringType: item.offeringType,
        designTimeValues: item.designTimeValues,
        lifecycleStatus: item.lifecycleStatus,
        isSellable: item.isSellable,
        effectiveFrom: item.effectiveFrom,
        effectiveTo: item.effectiveTo,
        isActive: item.isActive,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        charges: chargesByOffering.get(item.id) ?? [],
      })),
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    })
  } catch (err) {
    console.error('[cpq/product-offerings.GET]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

export async function POST(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const body = cpqProductOfferingCreateSchema.parse(await req.json())
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId }

    // Validate that the spec exists
    const spec = await ctx.em.findOne(CpqProductSpecification, {
      id: body.specId,
      ...scope,
      deletedAt: null,
    })
    if (!spec) return NextResponse.json({ error: 'Specification not found' }, { status: 400 })

    // V-OFF-7: offeringType must match spec's specType. When the caller omits
    // it, the offering takes the specification's type.
    const offeringType = body.offeringType ?? (spec.specType === 'bundle' ? 'bundle' : 'simple')
    if (offeringType !== spec.specType) throw offeringTypeMismatch(offeringType, spec.specType)

    const productService = ctx.container.resolve('cpqProductService') as DefaultCpqProductService
    const catalogRules = ctx.container.resolve('cpqCatalogRulesService') as DefaultCpqCatalogRulesService
    // V-OFF-2: the specification must be in use (not switched off, not deprecated).
    catalogRules.assertSpecificationAcceptsOfferings(spec)
    // V-OFF-3..5: design-time values fit the specification's design-time attributes.
    await productService.assertDesignTimeValues({ specId: spec.id, ...scope, values: body.designTimeValues ?? {} })
    // V-OFF-6: a channel offer must belong to the specification's catalog product.
    if (body.catalogOfferId) {
      await catalogRules.assertCatalogOfferForSpecification({ catalogOfferId: body.catalogOfferId, productId: spec.productId, ...scope })
    }
    // #133: when the caller omits `isSellable`, the spec's default pre-fills it.
    const isSellable = body.isSellable ?? spec.defaultOfferingSellable ?? true
    const create = async (em: EntityManager) => {
      const created = em.create(CpqProductOffering, { ...body, offeringType, isSellable, ...scope })
      await em.flush()
      return created
    }
    // V-OFF-8: a new bundle offering has no components yet, so it can start
    // `active` only when its specification has no required slot group. Check
    // and insert hold the specification's V-OFF-8 lock, so a concurrent slot
    // change cannot make a group required in between.
    const bundleService = ctx.container.resolve('cpqBundleService') as DefaultCpqBundleService
    const entity =
      offeringType === 'bundle' && body.lifecycleStatus === 'active'
        ? await bundleService.withBundleSpecLock([spec.id], scope, async (em, bundles) => {
            await bundles.assertBundleCanBeActive(spec.id, null, scope)
            return create(em)
          })
        : await create(ctx.em)

    return NextResponse.json(
      {
        id: entity.id,
        specId: entity.specId,
        catalogOfferId: entity.catalogOfferId,
        code: entity.code,
        name: entity.name,
        description: entity.description,
        offeringType: entity.offeringType,
        designTimeValues: entity.designTimeValues,
        lifecycleStatus: entity.lifecycleStatus,
        isSellable: entity.isSellable,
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
    const ruleError = catalogRuleErrorResponse(err)
    if (ruleError) return ruleError
    console.error('[cpq/product-offerings.POST]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

export async function PUT(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const body = cpqProductOfferingUpdateSchema.parse(await req.json())
    const { id, ...updates } = body
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId, deletedAt: null }

    const entity = await ctx.em.findOne(CpqProductOffering, { id, ...scope })
    if (!entity) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    // The detail page always resends every field, so each rule below runs
    // only when a field it depends on really changes (a value equal to the
    // stored one is not a change); rows stored before a rule existed stay
    // editable.
    const tenantScope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId }
    const specChanged = updates.specId !== undefined && updates.specId !== entity.specId
    const typeChanged = updates.offeringType !== undefined && updates.offeringType !== entity.offeringType
    const valuesChanged =
      updates.designTimeValues !== undefined && !isSameJsonValue(updates.designTimeValues, entity.designTimeValues ?? {})
    const nextCatalogOfferId = updates.catalogOfferId !== undefined ? updates.catalogOfferId : entity.catalogOfferId ?? null
    const catalogOfferChanged =
      updates.catalogOfferId !== undefined && (updates.catalogOfferId ?? null) !== (entity.catalogOfferId ?? null)
    const checkCatalogOffer = !!nextCatalogOfferId && (catalogOfferChanged || specChanged)
    const nextSpecId = updates.specId ?? entity.specId
    const productService = ctx.container.resolve('cpqProductService') as DefaultCpqProductService
    const catalogRules = ctx.container.resolve('cpqCatalogRulesService') as DefaultCpqCatalogRulesService

    if (specChanged || typeChanged || checkCatalogOffer) {
      const spec = await ctx.em.findOne(CpqProductSpecification, { id: nextSpecId, ...tenantScope, deletedAt: null })
      if (!spec) return NextResponse.json({ error: 'Specification not found' }, { status: 400 })
      // V-OFF-7: the resulting offeringType must still match the spec's specType.
      if (specChanged || typeChanged) {
        const offeringType = updates.offeringType ?? entity.offeringType ?? 'simple'
        if (offeringType !== spec.specType) throw offeringTypeMismatch(offeringType, spec.specType)
      }
      // V-OFF-2: moving to another specification needs one in use.
      if (specChanged) catalogRules.assertSpecificationAcceptsOfferings(spec)
      // V-OFF-6: the channel offer must belong to the (new) spec's product.
      if (checkCatalogOffer && nextCatalogOfferId) {
        await catalogRules.assertCatalogOfferForSpecification({ catalogOfferId: nextCatalogOfferId, productId: spec.productId, ...tenantScope })
      }
    }

    // V-OFF-3..5: changed design-time values (or a new spec) must fit the spec.
    if (valuesChanged || specChanged) {
      await productService.assertDesignTimeValues({
        specId: nextSpecId,
        ...tenantScope,
        values: updates.designTimeValues ?? entity.designTimeValues ?? {},
      })
    }

    // V-OFF-8: a bundle offering becomes `active` only with a component in
    // every required slot group. Check and write hold the V-OFF-8 lock of the
    // specification(s), so a concurrent component removal or slot change
    // cannot slip in between.
    const nextType = updates.offeringType ?? entity.offeringType
    const nextLifecycle = updates.lifecycleStatus ?? entity.lifecycleStatus
    const becomesActive = nextLifecycle === 'active' && (entity.lifecycleStatus !== 'active' || specChanged || typeChanged)
    const write = async (em: EntityManager) => {
      const target = em === ctx.em ? entity : await em.findOne(CpqProductOffering, { id, ...scope })
      if (!target) return null
      em.assign(target, updates)
      await em.flush()
      return target
    }
    let saved: CpqProductOffering | null
    if (nextType === 'bundle' && becomesActive) {
      const bundleService = ctx.container.resolve('cpqBundleService') as DefaultCpqBundleService
      saved = await bundleService.withBundleSpecLock(
        [entity.specId, nextSpecId],
        tenantScope,
        async (em, bundles) => {
          await bundles.assertBundleCanBeActive(nextSpecId, entity.id, tenantScope)
          return write(em)
        },
        { lockOfferingId: entity.id },
      )
    } else {
      saved = await write(ctx.em)
    }
    if (!saved) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    return NextResponse.json({
      id: saved.id,
      specId: saved.specId,
      catalogOfferId: saved.catalogOfferId,
      code: saved.code,
      name: saved.name,
      description: saved.description,
      offeringType: saved.offeringType,
      designTimeValues: saved.designTimeValues,
      lifecycleStatus: saved.lifecycleStatus,
      isSellable: saved.isSellable,
      effectiveFrom: saved.effectiveFrom,
      effectiveTo: saved.effectiveTo,
      metadata: saved.metadata,
      isActive: saved.isActive,
      createdAt: saved.createdAt,
      updatedAt: saved.updatedAt,
    })
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: 'Validation error', details: err.issues }, { status: 400 })
    }
    const ruleError = catalogRuleErrorResponse(err)
    if (ruleError) return ruleError
    console.error('[cpq/product-offerings.PUT]', err)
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

    // XD-223 V-OFF-8: not the last component of a required group of an
    // active bundle. Check and soft delete run under the V-OFF-8 lock of each
    // bundle specification that uses the offering.
    const bundleService = ctx.container.resolve('cpqBundleService') as DefaultCpqBundleService
    const deleted = await bundleService.softDeleteOffering(id, {
      organizationId: ctx.organizationId,
      tenantId: ctx.tenantId,
    })
    if (!deleted) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    return NextResponse.json({ success: true })
  } catch (err) {
    const ruleError = catalogRuleErrorResponse(err)
    if (ruleError) return ruleError
    console.error('[cpq/product-offerings.DELETE]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

const OFFERING_RULES_DESCRIPTION =
  'Rules (XD-187, XD-223): V-OFF-2 the specification is not switched off or deprecated; V-OFF-3 every required design-time attribute has a value; V-OFF-4 each design-time value fits its attribute type, options and number constraints; V-OFF-5 `filter_options` dependencies between design-time values hold; V-OFF-6 `catalogOfferId` is a catalog offer of the specification\'s product; V-OFF-8 a bundle offering is `active` only with a component in every required slot group.'

export const openApi: OpenApiRouteDoc = {
  tag: 'CPQ Products',
  summary: 'CPQ product offerings',
  methods: {
    GET: {
      summary: 'List CPQ product offerings, or get one by id with its specification and charges',
      description:
        'With `id` returns the offering plus its specification, charges and (for bundles) components with slots and child offerings. Otherwise a paged list with charges per offering; `search` matches code, name or description. `isSellable=true` lists only offerings that can be quoted on their own; an offering with `isSellable: false` can only be quoted as a bundle component.',
      query: cpqPaginationQuery.extend({
        id: z.string().uuid().optional(),
        specId: z.string().uuid().optional(),
        lifecycleStatus: z.enum(['draft', 'active', 'deprecated']).optional(),
        code: z.string().optional(),
        offeringType: z.enum(['simple', 'bundle']).optional(),
        isActive: z.enum(['true', 'false']).optional(),
        isSellable: z.enum(['true', 'false']).optional().describe('`true` hides component-only offerings (only sold inside a bundle)'),
        search: z.string().optional(),
        sortField: z.enum(['createdAt', 'updatedAt', 'code', 'name', 'lifecycleStatus', 'offeringType']).optional(),
        sortDir: cpqSortDirQuery,
      }),
      responses: [{ status: 200, description: 'Offering detail, or paged list of offerings' }],
      errors: [cpqErrorDoc(404, 'Offering not found'), cpqErrorDoc(500, 'Internal error')],
    },
    POST: {
      summary: 'Create a CPQ product offering for a specification',
      description: `\`offeringType\` is optional: when omitted it is taken from the specification's \`specType\`. When sent, it must match \`specType\` (V-OFF-7). \`isSellable\` is optional: when omitted it is taken from the specification's \`defaultOfferingSellable\`. ${OFFERING_RULES_DESCRIPTION} A new bundle offering has no components yet, so it can be created \`active\` only when its specification has no required slot group: create it as \`draft\`, add the components, then set it \`active\`.`,
      requestBody: { schema: cpqProductOfferingCreateSchema },
      responses: [{ status: 201, description: 'Created offering' }],
      errors: [
        catalogRuleErrorDoc(400, 'Validation error, specification not found, or a V-OFF-2..8 rule violation; a rule refusal carries `code`, `params` and, for design-time values (V-OFF-3..5), `details` per attribute with their own `params`'),
        cpqErrorDoc(500, 'Internal error'),
      ],
    },
    PUT: {
      summary: 'Update a CPQ product offering',
      description: `${OFFERING_RULES_DESCRIPTION} On update a rule runs only when a field it depends on changes: V-OFF-2 and V-OFF-7 on a spec or type change, V-OFF-3..5 on changed design-time values or spec, V-OFF-6 on a changed channel offer or spec, V-OFF-8 when a bundle offering becomes \`active\`.`,
      requestBody: { schema: cpqProductOfferingUpdateSchema },
      responses: [{ status: 200, description: 'Updated offering' }],
      errors: [
        catalogRuleErrorDoc(400, 'Validation error, missing id, specification not found, or a V-OFF-2..8 rule violation; a rule refusal carries `code`, `params` and, for design-time values (V-OFF-3..5), `details` per attribute with their own `params`'),
        cpqErrorDoc(404, 'Record not found'),
        cpqErrorDoc(500, 'Internal error'),
      ],
    },
    DELETE: {
      summary: 'Soft-delete a CPQ product offering',
      description:
        'Soft-deletes the offering together with the bundle components that point at it (`childOfferingId`): a component behind a deleted offering covers no slot and cannot be quoted. Components of the offering itself (when it is a bundle) are kept. V-OFF-8 (XD-223): an offering that is the last component of a required slot group (`cardinalityMin >= 1`) of an `active` bundle offering cannot be deleted; the route answers 400 `{ error: \'V-OFF-8: ...\', code: \'V-OFF-8\', details }` naming the bundle offering and the group. Add another component to the group first, or set the bundle offering to draft. Draft bundles are not checked.',
      requestBody: { schema: cpqDeleteByIdBody },
      responses: [{ status: 200, description: 'Deleted', schema: cpqSuccessResponseSchema }],
      errors: [
        catalogRuleErrorDoc(400, 'Missing or invalid id, or `V-OFF-8` (the offering is the last component of a required slot group of an active bundle); the rule body carries `code`, `params` (`reason: offering_removal`, `offeringName`, `bundles: [{ name, groups }]`) and one `details` entry per bundle'),
        cpqErrorDoc(404, 'Record not found'),
        catalogBusyErrorDoc,
        cpqErrorDoc(500, 'Internal error'),
      ],
    },
  },
}
