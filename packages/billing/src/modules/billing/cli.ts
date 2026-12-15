import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { EntityManager } from '@mikro-orm/postgresql'
import { seedBillingDemo } from './lib/seeds/demo'
import { applyBillingSchedules, formatScheduleReport } from './lib/scheduleCli'
import type { SchedulerContainer } from './lib/billingSchedules'

/**
 * `mercato billing seed [--reset] [--tenant <id>] [--org <id>]`
 *
 * Loads self-contained billing test data (demo accounts + recurring/usage
 * items + an unrated usage record) into a single tenant. With no `--tenant`/
 * `--org`, it resolves the first (primary) organization created by
 * `mercato init`. `--reset` clears the seed's own rows first.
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
      `[billing seed] Multiple organizations found — defaulting to "${org.name}" (${org.id}). ` +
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
      console.error(
        '[billing seed] No organization found. Run "yarn initialize" first, or pass --org <id>.',
      )
      return
    }

    const res = await seedBillingDemo(em, scope, { reset })
    console.log(
      `[billing seed] tenant=${scope.tenantId} org=${scope.organizationId}${reset ? ' (reset)' : ''}\n` +
        `  ✓ accounts +${res.accountsCreated}, items +${res.itemsCreated}, usage +${res.usageCreated} ` +
        `(existing rows left untouched)\n` +
        `  → Bill Runs · New run · As-of = today · Real → invoice for the previous month.`,
    )
  },
}

/**
 * `mercato billing payments-sample [--out <file>] [--tenant <id>] [--org <id>]`
 *
 * Spec C demo: writes a bank CSV built from the organization's posted,
 * unpaid invoices (and a top-up receipt, if any) that shows every matcher
 * outcome after one upload on Billing → Payments. Run a real bill run and
 * post a few invoices first.
 */
const paymentsSample: ModuleCli = {
  command: 'payments-sample',
  async run(rest) {
    const args = parseArgs(rest)
    const container = await createRequestContainer()
    const em = container.resolve<EntityManager>('em')
    const scope = await resolveScope(em, args)
    if (!scope) {
      console.error('[billing payments-sample] No organization found. Pass --org <id>.')
      return
    }
    const { buildPaymentsSampleCsv, loadSampleSources } = await import('./lib/seeds/paymentsSample')
    const { writeFile } = await import('node:fs/promises')
    const sources = await loadSampleSources(em, scope)
    const out = typeof args.out === 'string' ? args.out : 'payments-sample.csv'
    const sample = buildPaymentsSampleCsv({ ...sources, date: new Date().toISOString().slice(0, 10) })
    await writeFile(out, sample.csv, 'utf8')
    console.log(`[billing payments-sample] wrote ${sample.rows} rows to ${out}`)
    for (const note of sample.missing) console.log(`  · skipped ${note}`)
  },
}

/**
 * `mercato billing schedule [--run] [--tenant <id>] [--org <id>]`
 *
 * xd-249 (decided 2026-12-01): registers the billing scheduler entries for
 * every active organization, or the ones matching `--tenant` / `--org`: the
 * tenant's reaper and reconciliation rows (one each per tenant; created when
 * missing, an operator's enabled / disabled choice is kept) and each opted-in
 * organization's scheduled Bill Run row. Run it once after upgrading.
 * `setup.ts` covers organizations made by `mercato init` / the demo runner;
 * tenants and organizations created in the admin UI get their tenant rows
 * from the `directory.*.created` subscribers, and their Bill Run row when the
 * schedule is turned on in settings.
 * `--run` also runs the scheduled Bill Run now for organizations that
 * opted in (at most once per day). Idempotent.
 */
const schedule: ModuleCli = {
  command: 'schedule',
  async run(rest) {
    const args = parseArgs(rest)
    const container = await createRequestContainer()
    const em = container.resolve<EntityManager>('em')
    const scopes = await resolveAllScopes(em, args)
    if (scopes.length === 0) {
      console.error('[billing schedule] No matching organization found.')
      return
    }
    const reports = await applyBillingSchedules({
      em,
      container: container as unknown as SchedulerContainer,
      scopes,
      run: args.run === true,
    })
    for (const report of reports) console.log(formatScheduleReport(report))
    if (reports.some((report) => report.registration.failed.length > 0)) process.exitCode = 1
  },
}

/**
 * `mercato billing funding-check [--as-of YYYY-MM-DD] [--tenant <id>] [--org <id>]`
 *
 * Spec 2026-12-10 (UC-B3, rule 15, BD9): runs the funded prepaid funding
 * check now for every active organization, or the ones matching `--tenant` /
 * `--org`: accounts past their grace and still unfunded lapse, funded ones
 * are restored, pending activations are decided. `--as-of` (default today,
 * UTC) must not be after today unless the organization allows future
 * processing dates. Idempotent; a no-op for organizations in `off` mode.
 */
const fundingCheck: ModuleCli = {
  command: 'funding-check',
  async run(rest) {
    const args = parseArgs(rest)
    const asOf = typeof args['as-of'] === 'string' ? args['as-of'] : undefined
    if (asOf !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
      console.error('[billing funding-check] --as-of must be YYYY-MM-DD.')
      process.exitCode = 1
      return
    }
    const container = await createRequestContainer()
    const em = container.resolve<EntityManager>('em')
    const scopes = await resolveAllScopes(em, args)
    if (scopes.length === 0) {
      console.error('[billing funding-check] No matching organization found.')
      return
    }
    const { runFundingCheck } = await import('./lib/fundingState')
    for (const scope of scopes) {
      try {
        const result = await runFundingCheck(em.fork(), scope, { asOfDate: asOf, cache: container })
        console.log(
          `[billing funding-check] org=${scope.organizationId} mode=${result.mode} as-of=${result.asOfDate} ` +
            `checked=${result.checked} lapsed=${result.lapsed} restored=${result.restored} ` +
            `grace_started=${result.graceStarted} skipped=${result.skipped} failed=${result.failed}`,
        )
        if (result.failed > 0) process.exitCode = 1
      } catch (err) {
        console.error(`[billing funding-check] org=${scope.organizationId} failed:`, err instanceof Error ? err.message : err)
        process.exitCode = 1
      }
    }
  },
}

export async function resolveAllScopes(
  em: EntityManager,
  args: Record<string, string | boolean>,
): Promise<Array<{ tenantId: string; organizationId: string }>> {
  const { Organization } = await import('@open-mercato/core/modules/directory/data/entities')
  // A deleted tenant keeps its organizations (the delete touches only the
  // tenant), so filter on the tenant too, or this re-registers the rows the
  // `directory.tenant.deleted` subscriber removed.
  const where: Record<string, unknown> = { isActive: true, deletedAt: null, tenant: { deletedAt: null } }
  if (typeof args.org === 'string') where.id = args.org
  if (typeof args.tenant === 'string') where.tenant = { id: args.tenant, deletedAt: null }
  const orgs = await em.find(Organization, where as never, { orderBy: { createdAt: 'asc' } as never })
  return orgs.map((org) => ({ organizationId: org.id, tenantId: org.tenant.id }))
}

export default [seed, paymentsSample, schedule, fundingCheck]
