/**
 * Device carry-over on a plan change (Walix item 4). Pure.
 *
 * A plan change on an Amend / Renew quote removes the old plan's bundle line
 * (and with it the mirrored device line under it) and adds the new plan's
 * bundle, whose default device line adds a fresh device. Applied literally,
 * the loaned device at the customer's site was `returned` and a new `pending`
 * device without its details (serial, brand, model) appeared, although the
 * same box stays installed.
 *
 * Rule: when the change cancels the item a device belongs to, and adds, under
 * a NEW parent line (an `add` line of the same change), a device line of the
 * same kind, the device moves to the new parent item instead: it keeps its
 * id, status, device details and billing (nothing is returned, nothing new is
 * created or billed). "Same kind" is the same device offering, else the same
 * product, else the same specification. Only a device at the customer's site
 * (`delivered` / `active`) moves; a device swap under a kept bundle (remove
 * the device line, add another one) is not a plan change and still returns
 * the old device and adds a pending one. To swap the box on a plan change,
 * change the plan and swap the device in two quotes.
 */

/** Statuses of a device at the customer's site: the ones a plan change carries over. */
export const CARRY_OVER_DEVICE_STATUSES = ['delivered', 'active'] as const

export type CarryOverDevice = {
  id: string
  subscriptionItemId?: string | null
  offeringId?: string | null
  productId?: string | null
  specId?: string | null
  status: string
}

/** A device `add` line whose parent line is itself added by the same change. */
export type CarryOverDeviceLine = {
  quoteLineId: string
  offeringId?: string | null
  productId?: string | null
  specId?: string | null
}

type Identity = Pick<CarryOverDevice, 'offeringId' | 'productId' | 'specId'>

/** Same kind of device: same offering, else same product, else same specification. */
export function isSameDeviceKind(device: Identity, line: Identity): boolean {
  if (device.offeringId && line.offeringId) return device.offeringId === line.offeringId
  if (device.productId && line.productId) return device.productId === line.productId
  return Boolean(device.specId && line.specId && device.specId === line.specId)
}

/**
 * Which device each new device line takes over, by quote line id. Lines are
 * matched in order; a device is taken at most once. `devices` are the ones
 * under the items the change cancels.
 */
export function planDeviceCarryOver<TDevice extends CarryOverDevice>(input: {
  devices: ReadonlyArray<TDevice>
  cancelledItemIds: ReadonlySet<string>
  lines: ReadonlyArray<CarryOverDeviceLine>
}): Map<string, TDevice> {
  const out = new Map<string, TDevice>()
  const taken = new Set<string>()
  const onSite = new Set<string>(CARRY_OVER_DEVICE_STATUSES)
  const candidates = input.devices.filter(
    (device) =>
      onSite.has(device.status) &&
      typeof device.subscriptionItemId === 'string' &&
      input.cancelledItemIds.has(device.subscriptionItemId),
  )
  for (const line of input.lines) {
    const device = candidates.find((candidate) => !taken.has(candidate.id) && isSameDeviceKind(candidate, line))
    if (!device) continue
    taken.add(device.id)
    out.set(line.quoteLineId, device)
  }
  return out
}
