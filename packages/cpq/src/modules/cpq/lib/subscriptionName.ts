/**
 * The subscription name after an ARC change that replaced top-level items,
 * e.g. a plan change "Walix Plus 600 Mbps" to "Walix Plus 900 Mbps".
 *
 * CPQ names a new subscription after its offerings: one name, or up to three
 * joined with ", " plus " (+N more)" (`buildSubscriptionName` in the order
 * service). Each top-level item the change removes is paired, in order, with
 * a top-level item it adds; where the removed item's name is a whole part of
 * the subscription name (the whole name, or one of its ", " parts), it is
 * replaced by the added item's name. A name an operator edited no longer
 * contains the old item name, so it stays as it is. When the change removes
 * and adds a different number of top-level items (for example it drops an
 * add-on and swaps the plan), the order does not tell which item replaced
 * which, so the name stays as it is. Pure.
 */
export function renameAfterItemSwap(
  name: string,
  removedNames: ReadonlyArray<string | null | undefined>,
  addedNames: ReadonlyArray<string | null | undefined>,
): string {
  const suffix = / \(\+\d+ more\)$/.exec(name)?.[0] ?? ''
  let body = suffix ? name.slice(0, -suffix.length) : name
  if (removedNames.length !== addedNames.length) return name
  for (let i = 0; i < removedNames.length; i++) {
    const removed = removedNames[i]?.trim()
    const added = addedNames[i]?.trim()
    if (!removed || !added || removed === added) continue
    body = replaceWholePart(body, removed, added)
  }
  return body + suffix
}

/** Replaces the first occurrence of `part` that is a whole ", "-separated part of `body`. */
function replaceWholePart(body: string, part: string, next: string): string {
  let from = 0
  while (from <= body.length) {
    const at = body.indexOf(part, from)
    if (at === -1) return body
    const end = at + part.length
    const startsPart = at === 0 || body.slice(Math.max(0, at - 2), at) === ', '
    const endsPart = end === body.length || body.slice(end, end + 2) === ', '
    if (startsPart && endsPart) return body.slice(0, at) + next + body.slice(end)
    from = at + 1
  }
  return body
}
