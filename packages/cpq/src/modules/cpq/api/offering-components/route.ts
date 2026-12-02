import { NextResponse } from 'next/server'
import { z } from 'zod'
import { cpqContextError, resolveCpqRouteContext } from '../context'
import { cpqOfferingComponentCreateSchema, cpqOfferingComponentUpdateSchema } from '../../data/validators'
import type { DefaultCpqBundleService } from '../../services/cpqBundleService'
import { bundleErrorResponse } from '../_helpers/bundleErrors'
import { catalogBusyErrorDoc, catalogRuleErrorDoc, catalogRuleErrorResponse } from '../_helpers/catalogRuleErrors'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { cpqErrorDoc, cpqDeleteByIdBody, cpqSuccessResponseSchema } from '../_helpers/quoteRouteOpenApi'
import { readTargetId } from '../_helpers/requestId'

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
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId }
    const service = ctx.container.resolve('cpqBundleService') as DefaultCpqBundleService

    const offeringId = url.searchParams.get('offeringId')
    if (!offeringId) return NextResponse.json({ error: 'offeringId is required' }, { status: 400 })

    const components = await service.getComponents(offeringId, scope)

    const slotId = url.searchParams.get('slotId')
    const filtered = slotId ? components.filter((c) => c.slotId === slotId) : components

    return NextResponse.json({ items: filtered })
  } catch (err) {
    console.error('[cpq/offering-components.GET]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

export async function POST(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const body = cpqOfferingComponentCreateSchema.parse(await req.json())
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId }
    const service = ctx.container.resolve('cpqBundleService') as DefaultCpqBundleService

    const component = await service.addComponent(body, scope)
    return NextResponse.json(component, { status: 201 })
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: 'Validation error', details: err.issues }, { status: 400 })
    }
    const mapped = catalogRuleErrorResponse(err) ?? bundleErrorResponse(err)
    if (mapped) return mapped
    console.error('[cpq/offering-components.POST]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

export async function PUT(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const body = cpqOfferingComponentUpdateSchema.parse(await req.json())
    const { id, ...updates } = body
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId }
    const service = ctx.container.resolve('cpqBundleService') as DefaultCpqBundleService

    const component = await service.updateComponent(id, updates, scope)
    if (!component) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    return NextResponse.json(component)
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: 'Validation error', details: err.issues }, { status: 400 })
    }
    const ruleError = catalogRuleErrorResponse(err)
    if (ruleError) return ruleError
    console.error('[cpq/offering-components.PUT]', err)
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

    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId }
    const service = ctx.container.resolve('cpqBundleService') as DefaultCpqBundleService

    const deleted = await service.removeComponent(id, scope)
    if (!deleted) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    return NextResponse.json({ success: true })
  } catch (err) {
    const ruleError = catalogRuleErrorResponse(err)
    if (ruleError) return ruleError
    console.error('[cpq/offering-components.DELETE]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

const V_OFF_8_COMPONENT_DESCRIPTION =
  'V-OFF-8 (XD-223): the last component of a required slot group (`cardinalityMin >= 1`) of an `active` bundle offering cannot be removed; the route answers 400 `{ error: \'V-OFF-8: ...\', code: \'V-OFF-8\' }` naming the slot group. Add another component to the group first, or set the offering to draft. Draft bundles are not checked.'

const COMPONENT_LOSS_ERRORS = [
  catalogRuleErrorDoc(400, 'Validation error, missing id, or `V-OFF-8` (the last component of a required slot group of an active bundle); the rule body carries `code` and `params` (`reason: component_removal`, `offeringName`, `groups`)'),
  cpqErrorDoc(404, 'Record not found'),
  catalogBusyErrorDoc,
  cpqErrorDoc(500, 'Internal error'),
]

export const openApi: OpenApiRouteDoc = {
  tag: 'CPQ Bundles',
  summary: 'CPQ offering components',
  methods: {
    GET: {
      summary: 'List the components (child offerings per slot) of a bundle offering',
      query: z.object({ offeringId: z.string().uuid(), slotId: z.string().uuid().optional() }),
      responses: [{ status: 200, description: '`{ items }` components of the offering' }],
      errors: [cpqErrorDoc(400, 'offeringId is required'), cpqErrorDoc(500, 'Internal error')],
    },
    POST: {
      summary: 'Add a child offering to a slot of a bundle offering',
      requestBody: { schema: cpqOfferingComponentCreateSchema },
      description:
        'A removed (soft-deleted) component does not block adding the same child offering again; V-COMP-5 applies to live components only. The child offering must exist and not be deleted (400 `CHILD_OFFERING_NOT_FOUND`); the add runs under the V-OFF-8 lock of the bundle specification and waits for a concurrent delete of the child offering.',
      responses: [{ status: 201, description: 'Created component' }],
      errors: [
        catalogRuleErrorDoc(400, 'Validation error, bundle rule violation (`V-*` code), or `CHILD_OFFERING_NOT_FOUND` (the child offering does not exist or was deleted)'),
        cpqErrorDoc(404, 'Offering or slot not found'),
        cpqErrorDoc(409, 'V-COMP-5: the child offering was added concurrently, or `CATALOG_BUSY` (retry)'),
        cpqErrorDoc(500, 'Internal error'),
      ],
    },
    PUT: {
      summary: 'Update a bundle offering component',
      description: `${V_OFF_8_COMPONENT_DESCRIPTION} Switching a component off (\`isActive: false\`) counts as removing it.`,
      requestBody: { schema: cpqOfferingComponentUpdateSchema },
      responses: [{ status: 200, description: 'Updated component' }],
      errors: COMPONENT_LOSS_ERRORS,
    },
    DELETE: {
      summary: 'Remove a component from a bundle offering',
      description: V_OFF_8_COMPONENT_DESCRIPTION,
      requestBody: { schema: cpqDeleteByIdBody },
      responses: [{ status: 200, description: 'Removed', schema: cpqSuccessResponseSchema }],
      errors: COMPONENT_LOSS_ERRORS,
    },
  },
}
