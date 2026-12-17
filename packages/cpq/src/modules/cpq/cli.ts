import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { EntityManager } from '@mikro-orm/postgresql'
import { seedCpqDemo } from './lib/seeds/demo'
import { seedPriceAdjustmentDefaults } from './lib/priceAdjustmentDefaults'
import { registerStatusSchedule } from './setup'
import { getCpqSettings } from './lib/cpqSettings'
import { runStatusScheduleAsOf } from './lib/statusScheduleRun'
import { cpqStatusScheduleRunSchema } from './data/validators'
import type { DefaultCpqInventoryService } from './services/cpqInventoryService'

/**
 * `mercato cpq seed [--reset] [--tenant <id>] [--org <id>]`
 *
 * Loads a minimal, neutral CPQ test catalog (product + specification +
 * offering + charge) into a single tenant. With no `--tenant`/`--org` it
 * resolves the first (primary) organization created by `mercato init`.
 * `--reset` clears the seed's own rows first.
 *
 * For rich, vertical demo catalogs use `mercato demo_tenants seed --all`.
 */

function parseArgs(rest: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {}
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]
    if (!token || !token.startsWith('--')) continue
    const key = token.slice(2)
    const next = rest[i + 1]
    if (next === undefined || next.startsWith('--')) out[key] = true
    else {
      out[key] = next
      i++
    }
  }
  return out
}

async function resolveScope(
  em: EntityManager,
  args: Record<string, string | boolean>,
): Promise<{ tenantId: string; organizationId: string } | null> {
  const orgArg = typeof args.org === 'string' ? args.org : undefined
  const tenantArg = typeof args.tenant === 'string' ? args.tenant : undefined

  const { Organization } = await import('@open-mercato/core/modules/directory/data/entities')

  if (orgArg) {
    const org = await em.findOne(Organization, { id: orgArg } as never)
    if (!org) return null
    return { organizationId: org.id, tenantId: tenantArg ?? org.tenant.id }
  }

  const orgs = await em.find(
    Organization,
    { isActive: true } as never,
    { orderBy: { createdAt: 'asc' } as never, limit: 5 },
  )
  if (orgs.length === 0) return null
  const org = orgs[0]
  if (orgs.length > 1) {
    console.warn(
      `[cpq seed] Multiple organizations found — defaulting to "${org.name}" (${org.id}). ` +
        `Pass --org <id> to target another.`,
    )
  }
  return { organizationId: org.id, tenantId: tenantArg ?? org.tenant.id }
}

const seed: ModuleCli = {
  command: 'seed',
  async run(rest) {
    const args = parseArgs(rest)
    const reset = Boolean(args.reset)

    const container = await createRequestContainer()
    const em = container.resolve<EntityManager>('em')

    const scope = await resolveScope(em, args)
    if (!scope) {
      console.error('[cpq seed] No organization found. Run "yarn initialize" first, or pass --org <id>.')
      return
    }

    const res = await seedCpqDemo(em, scope, { reset })
    console.log(
      `[cpq seed] tenant=${scope.tenantId} org=${scope.organizationId}${reset ? ' (reset)' : ''}\n` +
        `  ✓ products +${res.productsCreated}, specs +${res.specsCreated}, ` +
        `offerings +${res.offeringsCreated}, charges +${res.chargesCreated} (existing rows left untouched)\n` +
        `  → Backend · CPQ · Product Specifications / Product Offerings.`,
    )
  },
}

/**
 * `mercato cpq seed-price-adjustments [--tenant <id>] [--org <id>]`
 *
 * Upgrade step for tenants created before negotiated prices shipped: adds the
 * `cpq.manual_price_adjustments` toggle and the `cpq.price_adjustment_reason`
 * dictionary for every active organization (or one, with `--org` /
 * `--tenant`). Idempotent — existing labels and toggle values are kept.
 * Pair with `mercato auth sync-role-acls` for the `cpq.quotes.adjust_price` grant.
 */
const seedPriceAdjustments: ModuleCli = {
  command: 'seed-price-adjustments',
  async run(rest) {
    const args = parseArgs(rest)
    const container = await createRequestContainer()
    const em = container.resolve<EntityManager>('em')
    const scopes = await resolveAllScopes(em, args)
    if (scopes.length === 0) {
      console.error('[cpq seed-price-adjustments] No matching organization found.')
      return
    }
    let failed = 0
    for (const scope of scopes) {
      try {
        await seedPriceAdjustmentDefaults(em.fork(), scope)
        console.log(`[cpq seed-price-adjustments] tenant=${scope.tenantId} org=${scope.organizationId} ✓`)
      } catch (error) {
        failed++
        console.error(`[cpq seed-price-adjustments] tenant=${scope.tenantId} org=${scope.organizationId} failed`, error)
      }
    }
    if (failed) process.exitCode = 1
  },
}

/**
 * `mercato cpq status-schedule [--run] [--as-of YYYY-MM-DD] [--tenant <id>] [--org <id>]`
 *
 * Review #3: registers the daily subscription status job for every active
 * organization (tenants created before it existed have no schedule), at the
 * organization's `statusScheduleTime` (CPQ settings, default 00:15 UTC), and
 * with `--run` applies the due status changes right away. `--as-of` (spec
 * 2026-12-10, UC-C10) runs it as of that day; a day after today (UTC) is
 * refused for an organization unless its CPQ settings allow future
 * processing dates. Idempotent.
 */
const statusSchedule: ModuleCli = {
  command: 'status-schedule',
  async run(rest) {
    const args = parseArgs(rest)
    const asOf = args['as-of']
    if (asOf !== undefined && (typeof asOf !== 'string' || !cpqStatusScheduleRunSchema.safeParse({ asOfDate: asOf }).success)) {
      console.error('[cpq status-schedule] --as-of needs a date as YYYY-MM-DD.')
      process.exitCode = 1
      return
    }
    const asOfDate = typeof asOf === 'string' ? asOf : undefined
    if (asOfDate && args.run !== true) {
      console.error('[cpq status-schedule] --as-of needs --run.')
      process.exitCode = 1
      return
    }
    const container = await createRequestContainer()
    const em = container.resolve<EntityManager>('em')
    const scopes = await resolveAllScopes(em, args)
    if (scopes.length === 0) {
      console.error('[cpq status-schedule] No matching organization found.')
      return
    }
    const service = container.resolve<DefaultCpqInventoryService>('cpqInventoryService')
    let failed = 0
    for (const scope of scopes) {
      const label = `tenant=${scope.tenantId} org=${scope.organizationId}`
      try {
        const settings = await getCpqSettings(em.fork(), scope)
        await registerStatusSchedule(container as never, scope.tenantId, scope.organizationId, settings.statusScheduleTime)
        if (args.run === true) {
          const result = await runStatusScheduleAsOf(em.fork(), service, scope, asOfDate)
          console.log(`[cpq status-schedule] ${label} applied as of ${result.asOfDate}`, { subscriptions: result.subscriptions, items: result.items })
        } else {
          console.log(`[cpq status-schedule] ${label} scheduled daily at ${settings.statusScheduleTime} UTC`)
        }
      } catch (error) {
        failed++
        console.error(`[cpq status-schedule] ${label} failed:`, error instanceof Error ? error.message : error)
      }
    }
    if (failed) process.exitCode = 1
  },
}

async function resolveAllScopes(
  em: EntityManager,
  args: Record<string, string | boolean>,
): Promise<Array<{ tenantId: string; organizationId: string }>> {
  const { Organization } = await import('@open-mercato/core/modules/directory/data/entities')
  const where: Record<string, unknown> = { isActive: true, deletedAt: null }
  if (typeof args.org === 'string') where.id = args.org
  if (typeof args.tenant === 'string') where.tenant = args.tenant
  const orgs = await em.find(Organization, where as never, { orderBy: { createdAt: 'asc' } as never })
  return orgs.map((org) => ({ organizationId: org.id, tenantId: org.tenant.id }))
}

export default [seed, seedPriceAdjustments, statusSchedule]
