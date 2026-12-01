---
'@dainamite/cpq': minor
---

One Price dialog per quote line, and one atomic write per adjustment target (spec 2026-11-27 CPQ / billing phases UX feedback, items 1 to 8).

- **API**: `PUT /api/cpq/quotes/{quoteId}/price-adjustments/target` replaces every adjustment on one target (whole line
  recurring / one-time / all charges, or one charge) in one undoable command (`cpq.quote_price_adjustment.replace_target`):
  phases back to back from month 1 (with `regular` gaps), then the price after them, or one price. Unchanged rows keep
  their id, author and date (`then.name` is optional and preserved). An empty PUT also removes the rows of a charge that
  has left the line. `POST …/target/preview` prices the same body without a write and reports overlaps and
  `MERGED_PHASES_TOO_MANY` in `errors`.
- **Merged phase limit**: billing takes at most 12 price phases per item, so a write that would leave a charge of the
  line with more than 12 merged phases (all the line's price changes together) answers 422 `MERGED_PHASES_TOO_MANY`
  (per-row POST / PATCH and the target PUT).
  The per-row POST / PATCH / DELETE are unchanged.
- **Reads** (additive): list items carry `createdByName` / `createdByEmail`; the list's `reasons[]` carry `active`
  (every dictionary entry is listed so stored rows read by name; only active ones can be picked);
  `GET /api/cpq/orders/{orderId}` returns `priceAdjustments` (the source quote's, read-only, with `reasonLabel`).
- **AI / MCP tools**: new write tool `cpq.set_line_price` sets one price or a ramp deal on one target through the
  target API. It previews first (proposes nothing on a conflict or pricing error), then shows an approval card by name
  (quote, customer, line, every phase with its resulting price, deal value change, reason, warnings); a direct MCP
  call without the card is refused. Allowlisted on `cpq.quoting_assistant`. New read tool
  `cpq.list_price_adjustments` lists every target by name with its phases (month ranges, names, resulting prices),
  reason and author. `cpq.get_quote` now labels each `schedule[]` phase (`label`). Cards, results and refusals are in
  the operator's language. Run `yarn generate` to register the tools.
- **UI**: a wide Price dialog (current prices with "Priced by", Applies to, One price / Price phases with Regular price
  steps and a Then row, suggested phase names, live preview, one save) opened by one icon-only **%** button on the line
  and on each charge; the separate Phases dialog and buttons are gone. The quote panel shows one row per target with
  author names; the order's Line items tab shows the same table read-only (spot `data-table:cpq.order_price_adjustments`).
- No schema change, no migration.
