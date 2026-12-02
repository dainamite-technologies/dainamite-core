import { NextResponse } from 'next/server'
import { z } from 'zod'
import { cpqContextError, resolveCpqRouteContext } from '../context'
import { cpqBundleSlotCreateSchema, cpqBundleSlotUpdateSchema } from '../../data/validators'
import type { DefaultCpqBundleService } from '../../services/cpqBundleService'
import { bundleErrorResponse } from '../_helpers/bundleErrors'
import { catalogBusyErrorDoc, catalogRuleErrorDoc, catalogRuleErrorResponse } from '../_helpers/catalogRuleErrors'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { cpqErrorDoc, cpqDeleteByIdBody, cpqSuccessResponseSchema } from '../_helpers/quoteRouteOpenApi'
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
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId }
    const service = ctx.container.resolve('cpqBundleService') as DefaultCpqBundleService

    const id = url.searchParams.get('id')
    if (id) {
      const slot = await service.getSlot(id, scope)
      if (!slot) return NextResponse.json({ error: 'Not found' }, { status: 404 })
      return NextResponse.json(slot)
    }

    const specId = url.searchParams.get('specId')
    if (!specId) return NextResponse.json({ error: 'specId is required' }, { status: 400 })

    const slots = await service.getSlots(specId, scope)
    return NextResponse.json({ items: slots })
  } catch (err) {
    console.error('[cpq/bundle-slots.GET]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

export async function POST(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const body = cpqBundleSlotCreateSchema.parse(await req.json())
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId }
    const service = ctx.container.resolve('cpqBundleService') as DefaultCpqBundleService

    const slot = await service.createSlot(body, scope)
    return NextResponse.json(slot, { status: 201 })
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: 'Validation error', details: err.issues }, { status: 400 })
    }
    const mapped = catalogRuleErrorResponse(err) ?? bundleErrorResponse(err)
    if (mapped) return mapped
    console.error('[cpq/bundle-slots.POST]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

export async function PUT(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const body = cpqBundleSlotUpdateSchema.parse(await req.json())
    const { id, ...updates } = body
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId }
    const service = ctx.container.resolve('cpqBundleService') as DefaultCpqBundleService

    const slot = await service.updateSlot(id, updates, scope)
    if (!slot) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    return NextResponse.json(slot)
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: 'Validation error', details: err.issues }, { status: 400 })
    }
    const ruleError = catalogRuleErrorResponse(err)
    if (ruleError) return ruleError
    if (err instanceof Error && err.message.startsWith('V-')) {
      return NextResponse.json({ error: err.message }, { status: 400 })
    }
    console.error('[cpq/bundle-slots.PUT]', err)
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

    const deleted = await service.deleteSlot(id, scope)
    if (!deleted) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    return NextResponse.json({ success: true })
  } catch (err) {
    const ruleError = catalogRuleErrorResponse(err)
    if (ruleError) return ruleError
    console.error('[cpq/bundle-slots.DELETE]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}

const V_OFF_8_SLOT_DESCRIPTION =
  'V-OFF-8 (XD-223): a slot change that makes a component group required (`cardinalityMin >= 1`) is refused with 400 `V-OFF-8` while an `active` bundle offering of the specification has no component for that group; the message lists those offerings by name. Draft bundles are not checked. Add the components first, set the offerings to draft, or create the slot as optional and raise the minimum once the components are in place.'

export const openApi: OpenApiRouteDoc = {
  tag: 'CPQ Bundles',
  summary: 'CPQ bundle slots',
  methods: {
    GET: {
      summary: 'List the slots of a bundle specification, or get one slot by id',
      description: 'With `id` returns a single slot; otherwise `specId` is required.',
      query: z.object({ id: z.string().uuid().optional(), specId: z.string().uuid().optional() }),
      responses: [{ status: 200, description: 'Slot, or `{ items }` slots of the specification' }],
      errors: [
        cpqErrorDoc(400, 'specId is required'),
        cpqErrorDoc(404, 'Slot not found'),
        cpqErrorDoc(500, 'Internal error'),
      ],
    },
    POST: {
      summary: 'Create a slot on a bundle specification',
      description: V_OFF_8_SLOT_DESCRIPTION,
      requestBody: { schema: cpqBundleSlotCreateSchema },
      responses: [{ status: 201, description: 'Created slot' }],
      errors: [
        catalogRuleErrorDoc(400, 'Validation error or bundle rule violation (`V-*` code); `V-OFF-8` answers `{ error, code, params, details }`: `params.reason` is `slot_required` or `slot_switch_off` (with `slotName`), `params.groups` and `params.offerings` name the groups and active bundle offerings, and `details` has one entry per affected offering'),
        cpqErrorDoc(404, 'Specification not found'),
        catalogBusyErrorDoc,
        cpqErrorDoc(500, 'Internal error'),
      ],
    },
    PUT: {
      summary: 'Update a bundle slot',
      description: `${V_OFF_8_SLOT_DESCRIPTION} On update this applies when the slot minimum rises, the slot is switched back on, it moves to another component group, or a new sortOrder makes it the group's first slot (a group's minimum is read from its first slot by sortOrder, createdAt, id). Switching a slot off (\`isActive: false\`) drops its requirement and its components: it is refused with 400 \`V-OFF-8\` ("Switching off slot <name> would leave required slot group ...") only when another active required slot keeps the group required and an active bundle offering has its only component of the group in this slot.`,
      requestBody: { schema: cpqBundleSlotUpdateSchema },
      responses: [{ status: 200, description: 'Updated slot' }],
      errors: [
        catalogRuleErrorDoc(400, 'Validation error or bundle rule violation (`V-*` code); `V-OFF-8` answers `{ error, code, params, details }`: `params.reason` is `slot_required` or `slot_switch_off` (with `slotName`), `params.groups` and `params.offerings` name the groups and active bundle offerings, and `details` has one entry per affected offering'),
        cpqErrorDoc(404, 'Slot not found'),
        catalogBusyErrorDoc,
        cpqErrorDoc(500, 'Internal error'),
      ],
    },
    DELETE: {
      summary: 'Delete a bundle slot',
      description:
        'Refused with 400 `SLOT_HAS_COMPONENTS` while active offering components still use the slot (a component whose bundle or child offering is deleted does not count). V-OFF-8 (XD-223): also refused with 400 `V-OFF-8` when deleting the slot makes a component group required that an `active` bundle offering of the specification has no component for (a group\'s minimum is read from its first slot, so deleting an optional first slot can make the group required). Runs under the bundle specification\'s V-OFF-8 lock.',
      requestBody: { schema: cpqDeleteByIdBody },
      responses: [{ status: 200, description: 'Deleted', schema: cpqSuccessResponseSchema }],
      errors: [
        catalogRuleErrorDoc(400, 'Missing or invalid id, `SLOT_HAS_COMPONENTS` (the slot still holds active components; `params`: `slotName`, `componentCount`, `childOfferingCount`, `offeringCount`, `components` (child offering names) and `offerings` (bundle offering names), at most 10 names each), or `V-OFF-8` with `params` (`reason: slot_delete`, `slotName`, `groups`, `offerings`) and one `details` entry per affected offering'),
        cpqErrorDoc(404, 'Slot not found'),
        catalogBusyErrorDoc,
        cpqErrorDoc(500, 'Internal error'),
      ],
    },
  },
}
