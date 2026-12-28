import { NextResponse } from 'next/server'
import { z } from 'zod'
import { cpqContextError, resolveCpqRouteContext } from '../context'
import { cpqCreateQuoteSchema } from '../../data/validators'
import { isQuotingError } from '../../services/cpqQuotingService'
import { resolveQuotingService } from '../resolveQuotingService'
import { CpqQuoteConfiguration } from '../../data/entities'
import { SalesQuote } from '@open-mercato/core/modules/sales/data/entities'
import { buildIlikeTerm } from '@open-mercato/shared/lib/db/buildIlikeTerm'
import { resolveCustomerRefs } from '../../lib/customerDisplayName'
import { enumLabels, findCustomerIdsByName, searchAlternatives, type SearchColumns } from '../../lib/listSearch'
import { cleanSearchTerm } from '../../lib/searchTerm'
import { CPQ_STATUSES } from '../../services/types'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { cpqErrorDoc, cpqPaginationQuery, cpqSortDirQuery } from '../_helpers/quoteRouteOpenApi'

const QUOTE_SEARCH_COLUMNS: SearchColumns = {
  currency: 'currencyCode',
  ids: ['id', 'quoteId', 'customerId'],
  versions: ['version'],
  summaryAmounts: ['nrcTotal', 'mrcTotal'],
  instants: ['createdAt'],
  labels: [{ field: 'cpqStatus', options: enumLabels('cpq.quotes.status', CPQ_STATUSES) }],
}

/**
 * Upper bound on sales quotes a quote-number search expands to. A search
 * string that matches more quotes than this is too broad to be useful; the
 * newest matches win.
 */
const QUOTE_NUMBER_SEARCH_LIMIT = 1000

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['cpq.quotes.manage'] },
  GET: { requireAuth: true, requireFeatures: ['cpq.quotes.view'] },
}

export async function POST(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const body = cpqCreateQuoteSchema.parse(await req.json())
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId }

    const service = resolveQuotingService(ctx)
    const result = await service.createQuote(body, scope)
    return NextResponse.json(result, { status: 201 })
  } catch (err) {
    return handleError(err, 'cpq/quotes.POST')
  }
}

export async function GET(req: Request) {
  try {
    const ctx = await resolveCpqRouteContext(req)
    const contextError = cpqContextError(ctx)
    if (contextError) return contextError

    const url = new URL(req.url)
    const scope = { organizationId: ctx.organizationId, tenantId: ctx.tenantId, deletedAt: null }

    const page = Math.max(1, Number(url.searchParams.get('page') ?? '1'))
    const pageSize = Math.min(100, Math.max(1, Number(url.searchParams.get('pageSize') ?? '50')))

    const filters: Record<string, unknown> = { ...scope }

    const cpqStatus = url.searchParams.get('cpqStatus')
    if (cpqStatus) filters.cpqStatus = cpqStatus
    const currencyCode = url.searchParams.get('currencyCode')
    if (currencyCode) filters.currencyCode = currencyCode
    const customerId = url.searchParams.get('customerId')
    if (customerId) filters.customerId = customerId
    // Internal quotes (spec 2026-12-15, C1) belong to an order-entry flow and
    // stay out of the list unless the caller asks for them.
    if (url.searchParams.get('includeInternal') !== 'true') filters.isInternal = false

    // Search any column of the list, the quote number included
    // (case-insensitive substring, e.g. "00003" or "QUOTE-20261123-00003"),
    // or an exact id (quote configuration id, sales quote id or customer id). The id columns are uuid, so a substring
    // `$ilike` on them is a Postgres error (500); quote numbers live on the
    // sales quote, so they are matched there first.
    const search = cleanSearchTerm(url.searchParams.get('search'))
    if (search) {
      const searchFilters = await searchAlternatives(search, QUOTE_SEARCH_COLUMNS)
      const customerIds = await findCustomerIdsByName(ctx.container, search, {
        organizationId: ctx.organizationId,
        tenantId: ctx.tenantId,
      })
      if (customerIds.length > 0) searchFilters.push({ customerId: { $in: customerIds } })
      const numberMatches = await ctx.em.find(
        SalesQuote,
        {
          organizationId: ctx.organizationId,
          tenantId: ctx.tenantId,
          deletedAt: null,
          quoteNumber: { $ilike: buildIlikeTerm(search) },
        },
        { fields: ['id'], orderBy: { createdAt: 'desc' }, limit: QUOTE_NUMBER_SEARCH_LIMIT },
      )
      if (numberMatches.length > 0) searchFilters.push({ quoteId: { $in: numberMatches.map((q) => q.id) } })
      if (searchFilters.length === 0) {
        return NextResponse.json({ items: [], total: 0, page, pageSize, totalPages: 0 })
      }
      filters.$or = searchFilters
    }

    const ALLOWED_SORT_FIELDS = ['createdAt', 'updatedAt', 'cpqStatus', 'version', 'currencyCode'] as const
    const sortFieldParam = url.searchParams.get('sortField') ?? ''
    const sortField = (ALLOWED_SORT_FIELDS as readonly string[]).includes(sortFieldParam)
      ? (sortFieldParam as (typeof ALLOWED_SORT_FIELDS)[number])
      : 'createdAt'
    const sortDir = url.searchParams.get('sortDir') === 'asc' ? 'asc' : 'desc'

    const [items, total] = await ctx.em.findAndCount(CpqQuoteConfiguration, filters, {
      limit: pageSize,
      offset: (page - 1) * pageSize,
      orderBy: { [sortField]: sortDir },
    })

    // Enrich rows with `quoteNumber` (e.g. "QUOTE-20260512-00005") so the
    // list shows human-meaningful identifiers instead of truncated UUIDs.
    // Batched lookup keeps the cost flat regardless of page size.
    const salesQuoteIds = [...new Set(items.map((i) => i.quoteId).filter(Boolean))]
    const salesQuotes = salesQuoteIds.length > 0
      ? await ctx.em.find(SalesQuote, {
          id: { $in: salesQuoteIds },
          organizationId: ctx.organizationId,
          tenantId: ctx.tenantId,
        })
      : []
    const quoteNumberById = new Map<string, string | null>(
      salesQuotes.map((q) => [q.id, q.quoteNumber ?? null]),
    )
    // Customer names and kinds for the page, in one lookup, so the list links to the customer.
    const customers = await resolveCustomerRefs(ctx.em, items.map((i) => i.customerId), { organizationId: ctx.organizationId, tenantId: ctx.tenantId })

    return NextResponse.json({
      items: items.map((item) => ({
        ...item,
        quoteNumber: quoteNumberById.get(item.quoteId) ?? null,
        internal: item.isInternal === true,
        customerName: customers.get(item.customerId)?.name ?? null,
        customerKind: customers.get(item.customerId)?.kind ?? null,
      })),
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    })
  } catch (err) {
    return handleError(err, 'cpq/quotes.GET')
  }
}

function handleError(err: unknown, context: string) {
  if (err instanceof z.ZodError) {
    return NextResponse.json({ error: 'Validation error', details: err.issues }, { status: 400 })
  }
  if (isQuotingError(err)) {
    const body: Record<string, unknown> = { error: err.message }
    if (err.cpqStatus) body.cpqStatus = err.cpqStatus
    return NextResponse.json(body, { status: err.status })
  }
  console.error(`[${context}]`, err)
  return NextResponse.json({ error: 'Internal error' }, { status: 500 })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'CPQ Quotes',
  summary: 'CPQ quotes',
  methods: {
    POST: {
      summary: 'Create a CPQ quote for a customer',
      description:
        'Creates the CPQ quote configuration and its sales quote header (or links an existing sales quote via `quoteId`). Lines are added afterwards via `POST /api/cpq/quotes/{quoteId}/items`. `internal: true` marks a quote created in the background by an order-entry flow: it is left out of `GET /api/cpq/quotes` unless `includeInternal=true`, mirrored into the sales quote `metadata.cpqInternal`, returned as `internal`, and cannot change after create. A clone of an internal quote is a standard quote.',
      requestBody: { schema: cpqCreateQuoteSchema },
      responses: [{ status: 201, description: 'Created quote' }],
      errors: [
        cpqErrorDoc(400, 'Validation error'),
        cpqErrorDoc(404, 'Customer or sales quote not found'),
        cpqErrorDoc(500, 'Internal error'),
      ],
    },
    GET: {
      summary: 'List CPQ quotes',
      description: 'Paged list of CPQ quote configurations, each enriched with the sales `quoteNumber`, `internal`, `customerName` and `customerKind`. `search` matches the quote number (case-insensitive substring) or an exact quote, sales quote or customer id. Internal quotes (created with `internal: true`) are left out unless `includeInternal=true`.',
      query: cpqPaginationQuery.extend({
        cpqStatus: z.string().optional(),
        currencyCode: z.string().optional(),
        customerId: z.string().uuid().optional(),
        search: z.string().optional(),
        includeInternal: z.enum(['true', 'false']).optional().describe('`true` includes internal quotes created by an order-entry flow; default leaves them out'),
        sortField: z.enum(['createdAt', 'updatedAt', 'cpqStatus', 'version', 'currencyCode']).optional(),
        sortDir: cpqSortDirQuery,
      }),
      responses: [{ status: 200, description: '`{ items, total, page, pageSize, totalPages }`' }],
      errors: [cpqErrorDoc(500, 'Internal error')],
    },
  },
}
