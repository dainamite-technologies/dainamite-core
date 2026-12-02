import { NextResponse } from 'next/server'
import { z } from 'zod'
import { cpqContextError, resolveCpqRouteContext } from '../context'
import { CpqProductRelationship } from '../../data/entities'
import { cpqProductRelationshipCreateSchema, cpqProductRelationshipUpdateSchema } from '../../data/validators'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { cpqErrorDoc, cpqPaginationQuery, cpqDeleteByIdBody, cpqSuccessResponseSchema, CPQ_CRUD_BY_ID_ERRORS } from '../_helpers/quoteRouteOpenApi'
import { catalogRuleErrorDoc, catalogRuleErrorResponse, relationshipUniqueViolationResponse } from '../_helpers/catalogRuleErrors'
import type { DefaultCpqCatalogRulesService } from '../../services/cpqCatalogRulesService'
import { readTargetId } from '../_helpers/requestId'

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
    const page = Math.max(1, Number(url.searchParams.get('page') ?? '1'))
    const pageSize = Math.min(100, Math.max(1, Number(url.searchParams.get('pageSize') ?? '50')))
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId, deletedAt: null }

    const filters: Record<string, unknown> = { ...scope }
    const sourceSpecId = url.searchParams.get('sourceSpecId')
    if (sourceSpecId) filters.sourceSpecId = sourceSpecId
    const targetSpecId = url.searchParams.get('targetSpecId')
    if (targetSpecId) filters.targetSpecId = targetSpecId
    const relationshipType = url.searchParams.get('relationshipType')
    if (relationshipType) filters.relationshipType = relationshipType

    const [items, total] = await ctx.em.findAndCount(CpqProductRelationship, filters, {
      limit: pageSize,
      offset: (page - 1) * pageSize,
      orderBy: { createdAt: 'desc' },
    })

    return NextResponse.json({
      items: items.map((item) => ({
        id: item.id,
        sourceSpecId: item.sourceSpecId,
        targetSpecId: item.targetSpecId,
        relationshipType: item.relationshipType,
        cardinalityMin: item.cardinalityMin,
        cardinalityMax: item.cardinalityMax,
        condition: item.condition,
        metadata: item.metadata,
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
    console.error('[cpq/product-relationships.GET]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

export async function POST(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const body = cpqProductRelationshipCreateSchema.parse(await req.json())
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId }

    // XD-187 V-REL-1..5 and the (source, target, type) uniqueness.
    const catalogRules = ctx.container.resolve('cpqCatalogRulesService') as DefaultCpqCatalogRulesService
    await catalogRules.assertRelationshipValid({ ...scope, next: body })

    const entity = ctx.em.create(CpqProductRelationship, { ...body, ...scope })
    await ctx.em.flush()

    return NextResponse.json(
      {
        id: entity.id,
        sourceSpecId: entity.sourceSpecId,
        targetSpecId: entity.targetSpecId,
        relationshipType: entity.relationshipType,
        cardinalityMin: entity.cardinalityMin,
        cardinalityMax: entity.cardinalityMax,
        condition: entity.condition,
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
    const ruleError = catalogRuleErrorResponse(err) ?? relationshipUniqueViolationResponse(err)
    if (ruleError) return ruleError
    console.error('[cpq/product-relationships.POST]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

export async function PUT(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const body = cpqProductRelationshipUpdateSchema.parse(await req.json())
    const { id, ...updates } = body
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId, deletedAt: null }

    const entity = await ctx.em.findOne(CpqProductRelationship, { id, ...scope })
    if (!entity) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    // XD-187 V-REL-1..5 on the resulting row; only rules whose fields changed run.
    const catalogRules = ctx.container.resolve('cpqCatalogRulesService') as DefaultCpqCatalogRulesService
    await catalogRules.assertRelationshipValid({
      organizationId: ctx.organizationId,
      tenantId: ctx.tenantId,
      previous: {
        id: entity.id,
        sourceSpecId: entity.sourceSpecId,
        targetSpecId: entity.targetSpecId,
        relationshipType: entity.relationshipType,
        cardinalityMin: entity.cardinalityMin,
        cardinalityMax: entity.cardinalityMax ?? null,
      },
      next: {
        sourceSpecId: updates.sourceSpecId ?? entity.sourceSpecId,
        targetSpecId: updates.targetSpecId ?? entity.targetSpecId,
        relationshipType: updates.relationshipType ?? entity.relationshipType,
        cardinalityMin: updates.cardinalityMin ?? entity.cardinalityMin,
        cardinalityMax: updates.cardinalityMax !== undefined ? updates.cardinalityMax : entity.cardinalityMax ?? null,
      },
    })

    ctx.em.assign(entity, updates)
    await ctx.em.flush()

    return NextResponse.json({
      id: entity.id,
      sourceSpecId: entity.sourceSpecId,
      targetSpecId: entity.targetSpecId,
      relationshipType: entity.relationshipType,
      cardinalityMin: entity.cardinalityMin,
      cardinalityMax: entity.cardinalityMax,
      condition: entity.condition,
      metadata: entity.metadata,
      isActive: entity.isActive,
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt,
    })
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: 'Validation error', details: err.issues }, { status: 400 })
    }
    const ruleError = catalogRuleErrorResponse(err) ?? relationshipUniqueViolationResponse(err)
    if (ruleError) return ruleError
    console.error('[cpq/product-relationships.PUT]', err)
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
    const entity = await ctx.em.findOne(CpqProductRelationship, { id, ...scope })
    if (!entity) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    entity.deletedAt = new Date()
    await ctx.em.flush()

    return NextResponse.json({ success: true })
  } catch (err) {
    console.error('[cpq/product-relationships.DELETE]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

const RELATIONSHIP_RULES_DESCRIPTION =
  'Rules (XD-187): V-REL-1 source and target differ; V-REL-2 no circular `parent_child` chain; V-REL-3 no `excludes` together with `requires` or `parent_child` for the same pair, in either direction; V-REL-4 `cardinalityMin >= 0`; V-REL-5 `cardinalityMax >= cardinalityMin` when set. Both specifications must exist in the organization. Only live relationships count: a removed (soft-deleted) relationship does not block creating it again.'

export const openApi: OpenApiRouteDoc = {
  tag: 'CPQ Products',
  summary: 'CPQ product relationships',
  methods: {
    GET: {
      summary: 'List relationships between product specifications',
      description: 'Relationships (requires, excludes, parent_child) drive quote line validation and allowed child products.',
      query: cpqPaginationQuery.extend({
        sourceSpecId: z.string().uuid().optional(),
        targetSpecId: z.string().uuid().optional(),
        relationshipType: z.string().optional(),
      }),
      responses: [{ status: 200, description: '`{ items, total, page, pageSize, totalPages }`' }],
      errors: [cpqErrorDoc(500, 'Internal error')],
    },
    POST: {
      summary: 'Create a relationship between two product specifications',
      description: RELATIONSHIP_RULES_DESCRIPTION,
      requestBody: { schema: cpqProductRelationshipCreateSchema },
      responses: [{ status: 201, description: 'Created relationship' }],
      errors: [
        catalogRuleErrorDoc(400, 'Validation error, a specification not found (`SPEC_NOT_FOUND`), or a V-REL-1..5 rule violation; a rule refusal carries `code` and `params`'),
        catalogRuleErrorDoc(409, '`RELATIONSHIP_EXISTS`: a live relationship with the same source, target and type already exists; `params` names the specifications and the type (absent when a concurrent create hit the unique index)'),
        cpqErrorDoc(500, 'Internal error'),
      ],
    },
    PUT: {
      summary: 'Update a product specification relationship',
      description: `${RELATIONSHIP_RULES_DESCRIPTION} On update only the rules whose fields change run: V-REL-4 / V-REL-5 when a cardinality changes, the others when source, target or type change.`,
      requestBody: { schema: cpqProductRelationshipUpdateSchema },
      responses: [{ status: 200, description: 'Updated relationship' }],
      errors: [
        catalogRuleErrorDoc(400, 'Validation error, missing id, a specification not found (`SPEC_NOT_FOUND`), or a V-REL-1..5 rule violation; a rule refusal carries `code` and `params`'),
        cpqErrorDoc(404, 'Record not found'),
        catalogRuleErrorDoc(409, '`RELATIONSHIP_EXISTS`: a live relationship with the same source, target and type already exists; `params` names the specifications and the type (absent when a concurrent create hit the unique index)'),
        cpqErrorDoc(500, 'Internal error'),
      ],
    },
    DELETE: {
      summary: 'Soft-delete a product specification relationship',
      requestBody: { schema: cpqDeleteByIdBody },
      responses: [{ status: 200, description: 'Deleted', schema: cpqSuccessResponseSchema }],
      errors: CPQ_CRUD_BY_ID_ERRORS,
    },
  },
}
