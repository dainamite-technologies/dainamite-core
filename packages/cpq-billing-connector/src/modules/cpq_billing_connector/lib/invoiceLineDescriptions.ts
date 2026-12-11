import type { CpqCharge, CpqSubscriptionItem } from './chargeMapper'

/**
 * Connector setting: CPQ charge names in invoice line descriptions (spec
 * 2026-12-11 Walix upstream seams, item 6).
 *
 * A Billing Item's description (which billing copies to the invoice line) is
 * `<product name> - <charge text>`. The charge text is CPQ's generic
 * `charges[].description` ("Recurring charge", "One-time charge"). With the
 * setting on, the charge's `name` (the CPQ charge name or names, which CPQ
 * sends since this change) replaces it, e.g. "Fibra 300 - Servicio mensual";
 * a charge without a name keeps the generic text.
 *
 * Off by default: the text lands on customers' invoices, so existing
 * installations keep today's wording until they opt in. Only Billing Items
 * created after the switch are affected (activation, items added by an
 * amendment or renewal, re-rated items); existing items keep theirs.
 *
 * Stored with Open Mercato's module configs (`moduleConfigService`, module
 * `cpq_billing_connector`, name `invoice_line_charge_names`, boolean): per
 * tenant, falling back to the instance-wide value. Set it with
 * `setInvoiceLineChargeNames`, or `yarn mercato cpq_billing_connector
 * invoice-line-names --on [--tenant <id>]`. Without the configs module the
 * setting reads as off.
 */
export const CONNECTOR_CONFIG_MODULE = 'cpq_billing_connector'
export const INVOICE_LINE_CHARGE_NAMES_KEY = 'invoice_line_charge_names'

/** The `moduleConfigService` slice this needs, so tests need no container. */
export type ConnectorConfigService = {
  getValue: (
    moduleId: string,
    name: string,
    options?: { defaultValue?: unknown; scope?: { tenantId?: string | null } },
  ) => Promise<unknown>
  setValue: (moduleId: string, name: string, value: unknown, scope?: { tenantId?: string | null }) => Promise<unknown>
}

type Resolver = { resolve: (name: string) => unknown }

function configService(container: Resolver): ConnectorConfigService | null {
  try {
    const service = container.resolve('moduleConfigService') as ConnectorConfigService | undefined
    return service && typeof service.getValue === 'function' ? service : null
  } catch {
    return null
  }
}

/** True when the tenant (or, without a tenant value, the instance) turned the setting on. Off on any read failure. */
export async function readInvoiceLineChargeNames(container: Resolver, tenantId: string | null): Promise<boolean> {
  const service = configService(container)
  if (!service) return false
  try {
    const value = await service.getValue(CONNECTOR_CONFIG_MODULE, INVOICE_LINE_CHARGE_NAMES_KEY, {
      defaultValue: false,
      scope: { tenantId },
    })
    return value === true || value === 'true'
  } catch (err) {
    console.warn('[cpq_billing_connector] invoice line setting unavailable, using the generic charge text', err)
    return false
  }
}

/**
 * Turns the setting on or off for one tenant (`tenantId`) or, with
 * `tenantId: null`, for the whole instance. Throws when the configs module
 * is not available.
 */
export async function setInvoiceLineChargeNames(
  container: Resolver,
  enabled: boolean,
  scope: { tenantId: string | null },
): Promise<void> {
  const service = configService(container)
  if (!service) throw new Error('moduleConfigService is not available: enable the Open Mercato configs module')
  await service.setValue(CONNECTOR_CONFIG_MODULE, INVOICE_LINE_CHARGE_NAMES_KEY, enabled, { tenantId: scope.tenantId })
}

function withChargeName(charge: CpqCharge): CpqCharge {
  const name = typeof charge.name === 'string' ? charge.name.trim() : ''
  return name ? { ...charge, description: name } : charge
}

/** The items with each named charge's text replaced by its name (new objects; the event payload is not changed). */
export function withChargeNameDescriptions(items: CpqSubscriptionItem[]): CpqSubscriptionItem[] {
  return items.map((item) => ({ ...item, charges: (item.charges ?? []).map(withChargeName) }))
}

type PayloadWithItems = {
  tenantId?: string | null
  items?: CpqSubscriptionItem[]
  addedItems?: CpqSubscriptionItem[]
  changedItems?: CpqSubscriptionItem[]
}

/**
 * The event payload as the subscriber maps it: unchanged with the setting
 * off; with it on, a copy whose `items`, `addedItems` and `changedItems`
 * carry the charge names as their text.
 */
export async function applyInvoiceLineSetting<T extends PayloadWithItems>(container: Resolver, payload: T): Promise<T> {
  if (!(await readInvoiceLineChargeNames(container, payload.tenantId ?? null))) return payload
  return {
    ...payload,
    ...(Array.isArray(payload.items) ? { items: withChargeNameDescriptions(payload.items) } : {}),
    ...(Array.isArray(payload.addedItems) ? { addedItems: withChargeNameDescriptions(payload.addedItems) } : {}),
    ...(Array.isArray(payload.changedItems) ? { changedItems: withChargeNameDescriptions(payload.changedItems) } : {}),
  }
}
