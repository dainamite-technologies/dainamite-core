import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readInvoiceLineChargeNames, setInvoiceLineChargeNames } from './lib/invoiceLineDescriptions'

/**
 * `mercato cpq_billing_connector invoice-line-names [--on | --off] [--tenant <id>]`
 *
 * Connector setting `invoice_line_charge_names` (spec 2026-12-11 Walix
 * upstream seams, item 6): with it on, new Billing Items are described as
 * `<product> - <CPQ charge name>` instead of `<product> - Recurring charge`.
 * Without `--tenant` it sets the instance-wide value (tenants without their
 * own value follow it). Without `--on` / `--off` it prints the value.
 */
export function parseInvoiceLineNamesArgs(argv: string[]): { enable: boolean | null; tenantId: string | null } | { error: string } {
  let enable: boolean | null = null
  let tenantId: string | null = null
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--on' || token === '--off') {
      const value = token === '--on'
      if (enable !== null && enable !== value) return { error: 'Pass either --on or --off, not both.' }
      enable = value
    } else if (token === '--tenant') {
      const next = argv[i + 1]
      if (!next || next.startsWith('--')) return { error: '--tenant needs a tenant id.' }
      tenantId = next
      i++
    } else if (token) {
      return { error: `Unknown argument "${token}".` }
    }
  }
  return { enable, tenantId }
}

const invoiceLineNames: ModuleCli = {
  command: 'invoice-line-names',
  async run(argv) {
    const parsed = parseInvoiceLineNamesArgs(argv)
    if ('error' in parsed) {
      console.error(`[cpq_billing_connector invoice-line-names] ${parsed.error}`)
      console.error('Usage: mercato cpq_billing_connector invoice-line-names [--on | --off] [--tenant <id>]')
      process.exitCode = 1
      return
    }
    const container = await createRequestContainer()
    const where = parsed.tenantId ? `tenant ${parsed.tenantId}` : 'the instance'
    if (parsed.enable !== null) {
      await setInvoiceLineChargeNames(container, parsed.enable, { tenantId: parsed.tenantId })
    }
    const value = await readInvoiceLineChargeNames(container, parsed.tenantId)
    console.log(`[cpq_billing_connector] invoice_line_charge_names for ${where}: ${value ? 'on' : 'off'}`)
  },
}

export default [invoiceLineNames]
