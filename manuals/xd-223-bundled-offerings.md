# XD-223: Bundled Offerings — Step-by-Step Testing Manual

This manual covers end-to-end testing of bundled offerings: verifying the seed bundle, then using it in a quote that becomes an order and finally a subscription.

## Prerequisites

1. Start infrastructure and dev server:

```bash
docker compose up -d
yarn mercato init --reinstall
yarn dev
```

2. Open your browser: `http://localhost:3000/backend`
3. Log in: `superadmin@acme.com` / `secret`

> Seed data automatically creates a complete bundle:
> - 5 products (4 simple + 1 bundle: **GIX Connectivity Bundle**)
> - 5 specifications (4 simple + 1 bundle: **SPEC-GIX-CONNECTIVITY-BUNDLE**)
> - 5 offerings (4 simple + 1 bundle: **OFFER-GIX-CONNECTIVITY-BUNDLE**)
> - 4 bundle slots + 4 offering components
>
> **You can skip Part 1 and go directly to Part 2 if you want to test quoting immediately.**

---

## Part 1 — Verify the Bundle Definition (or Create from Scratch)

> Seed data already creates the full bundle. The steps below explain what was created and how to reproduce it manually for a new bundle.

### Step 1.1 — Verify / Create a Bundle Specification

The bundle concept starts at the **Product Specification** level (CPQ → Specifications), not in the Catalog. The catalog product (`GIX Connectivity Bundle`) already exists from seeds.

**To verify the seeded bundle:**

1. Sidebar → **CPQ** → **Specifications**
2. Find **"GIX Connectivity Bundle Specification"** — click on it
3. Confirm:

| Field | Expected Value |
|---|---|
| Code | `SPEC-GIX-CONNECTIVITY-BUNDLE` |
| Product | GIX Connectivity Bundle |
| Lifecycle Status | `active` |
| **Spec Type** | **`bundle`** |

**To create a new bundle from scratch:**

1. Sidebar → **CPQ** → **Specifications**
2. Click **"+ New Specification"**
3. Fill in the General tab — the key field is **Spec Type = `bundle`**
4. Select a product (must exist in Catalog first)
5. Save — a **"Bundle Slots"** tab appears (only visible when Spec Type = bundle)

### Step 1.2 — Verify / Add Bundle Slots

Each slot defines a "place" in the bundle filled by a child specification.

**To verify seeded slots:**

1. On the specification detail, click the **"Bundle Slots"** tab
2. You should see 4 slots:

| Name | Component Group | Target Specification | Min | Max | Sort Order |
|---|---|---|---|---|---|
| Access Port | `access` | GIX Access Port Specification | 1 | 1 | 0 |
| Internet Peering | `peering` | GIX Internet Peering Specification | 0 | 1 | 1 |
| Mobile Peering | `peering` | GIX Mobile Peering Specification | 0 | 1 | 2 |
| Cloud Connect | `cloud` | GIX Cloud Connect Specification | 0 | 2 | 3 |

**To add a new slot manually:** click **"+ Add Slot"**, fill in the fields, save. A new slot starts active.

**To edit a slot:** click **Edit** on its row. The edit form has an **Active** checkbox: clear it to switch the slot off (a switched-off slot takes no components and does not count for bundle completeness; its row shows an **Inactive** tag), tick it to switch the slot back on. Both are checked by V-OFF-8 below.

> Rule refusals appear above the tabs in the language of the backoffice, as a plain sentence without the rule code (for example, in Polish: `Wyłączenie slotu „Access” zostawiłoby wymaganą grupę slotów „access” bez komponentu w tych aktywnych pakietach: ...`). The English texts below are what the API returns in `error`.

**Required slots and active bundles.** While the specification has **active** bundle offerings, a slot change that makes a component group required (a new group with *Min* 1 or more, raising *Min* from 0, switching a required slot back on, moving it to another group, or changing *Sort Order* so it becomes the group's first slot) is refused when one of those offerings has no component for the group: `V-OFF-8: Required slot group "<group>" would have no component on these active bundle offerings: <names>. ...`. Add the components to those offerings first (or set them to draft), or add the slot with *Min* 0, add the components, then raise *Min*. Draft bundles are not checked.

**Switching a slot off** (clearing **Active** in the slot edit form) drops its requirement and the components in it. It is refused only when another active required slot keeps the group required and an active bundle offering has its only component of the group in the slot being switched off: `V-OFF-8: Switching off slot <name> would leave required slot group "<group>" without a component on these active bundle offerings: <names>. ...`. Add a component in another slot of the group first, or set those offerings to draft.

**Deleting a slot.** A slot that still has active components cannot be deleted (`SLOT_HAS_COMPONENTS: Cannot delete slot <name>: it still holds <n> active offering component(s) (<components>) in bundle offering(s) <bundles>. ...`); remove those components from the bundle offerings first, or switch the slot off instead. Components of a deleted bundle offering, or behind a deleted child offering, do not count. A group's minimum comes from its first slot, so deleting an optional first slot can make the group required: that is refused while an active bundle offering has no component for the group: `V-OFF-8: Deleting slot <name> would leave required slot group "<group>" without a component on these active bundle offerings: <names>. ...`. Add the components first, or set those offerings to draft.

> A group's *Min* is read from its first slot (lowest *Sort Order*, then oldest). Keep *Min* and *Max* the same on every slot of a group: the API enforces it (V-SLOT-3), seeded data may not.

**Specification type.** The type (simple / bundle) of a specification is fixed once it has offerings or bundle slots, or once a slot of another bundle points at it as the target (`V-SPEC-5`).

**Deleting a specification.** A specification that is in use cannot be deleted (`SPEC_IN_USE`): while it has offerings, bundle slots of its own, slots of other bundles that point at it, or active customer inventory built on it. The refusal lists the offerings, slots and bundles by name and counts the inventory; delete the offerings and slots first (inventory blocks the delete until it ends; items and assets of a deleted subscription do not count).

> **Cardinality cheat sheet:**
> - `1:1` = required, exactly one
> - `0:1` = optional, at most one
> - `0:null` = optional, unlimited
> - `1:null` = required, at least one

### Step 1.3 — Verify / Create a Bundle Offering

**To verify the seeded offering:**

1. Sidebar → **CPQ** → **Offerings**
2. Find **"GIX Connectivity Bundle — Standard"** — click on it
3. Confirm:

| Field | Expected Value |
|---|---|
| Code | `OFFER-GIX-CONNECTIVITY-BUNDLE` |
| Specification | GIX Connectivity Bundle Specification |
| Lifecycle Status | `active` |
| **Offering Type** | **`bundle`** |

**To create a new bundle offering from scratch:**

1. Click **"+ New Offering"**
2. Select a bundle specification. The **Type** tag shows **Bundle**: an offering's type always follows its specification (V-OFF-7), so there is nothing to choose
3. Save — a **"Components"** tab appears (only visible for bundle offerings)

> The same applies on the specification's **Offerings** tab: the new offering takes the specification's type.

### Step 1.4 — Verify / Add Offering Components

Components link child offerings to the bundle's slots.

**To verify seeded components:**

1. On the offering detail, click the **"Components"** tab
2. You should see 4 components:

| Slot | Child Offering | Default? |
|---|---|---|
| Access Port | GIX Access Port Standard Offering | Yes |
| Internet Peering | GIX Internet Peering Standard Offering | Yes |
| Mobile Peering | GIX Mobile Peering Standard Offering | No |
| Cloud Connect | GIX Cloud Connect Standard Offering | No |

**To add components manually:** click **"+ Add"** in the relevant slot section, select the child offering, save.

**Activate the bundle.** A new bundle offering starts as **draft**. Once every required slot group (a slot with *Min* 1 or more) has at least one component, edit the offering and set **Lifecycle Status** to **active**. Saving it as active earlier, or creating it as active while the specification has a required group, is refused with `V-OFF-8: A bundle offering can be active only when every required slot group has a component; missing: <groups>`.

**Removing components from an active bundle.** The last component of a required slot group cannot be removed (or switched off) while the bundle offering is **active**: `V-OFF-8: The active bundle offering <name> needs a component in every required slot group; removing this component would leave "<group>" without one. ...`. Add another component to the group first, or set the offering to draft. Draft bundles are not checked.

**Confirmations.** Deleting a slot, an attribute, an offering, a charge or a relationship, and removing a component, opens a confirmation dialog: **Escape** or **Cancel** keeps the item, **Cmd/Ctrl+Enter** or the red button confirms. If the server refuses a delete (for example V-OFF-8), the reason appears above the tabs.

**Deleting a component offering.** An offering that is the last component of a required slot group of an **active** bundle cannot be deleted: `V-OFF-8: Offering <name> is the last component of a required slot group of an active bundle offering: "<group>" of <bundle>. ...`. Add another component to the group, or set the bundle to draft, then delete it. A component whose child offering was already deleted does not count: deleting the two children of a required group one after another is refused at the second one. The same refusal shows on the **Offerings** list (row or bulk **Delete**). A deleted offering leaves the bundles it was a component of: its component rows are deleted with it. A draft quote that still has a line for it under the bundle shows `V-QBUN-3: Offering "<name>" was deleted from the catalog and is no longer a component of bundle <bundle>`; remove that line.

**Adding a component.** The child offering must exist and not be deleted; otherwise: `CHILD_OFFERING_NOT_FOUND: The child offering does not exist or was deleted`.

> Two operators changing the same bundle specification at the same time (removing components, deleting offerings, changing slots, activating a bundle) are handled one after the other, so the rules above hold even then. In the rare case the specification keeps changing while a change waits, it answers `CATALOG_BUSY: ... try again`; nothing was saved, retry it.

> **Default? = Yes** means the component is added automatically when the bundle is added to a quote (Step 2.2). A component you removed can be added again. Only child offerings that are active with lifecycle status **Active** are added as defaults.

**Component-only offerings.** An offering created only to be part of a bundle should not be quoted on its own. On the child offering's detail page, untick **Sellable on its own?**. It then shows a **Component only** tag in the offerings list, disappears from the quote's **Add Offering** list and from the wizard offering step, and the API refuses it as a top-level line with `422 V-QLINE-1: Offering <code> can only be sold as part of a bundle`. It can still be a bundle component (default or added with **Add Component**) and keeps its own charges and price rules.

> To make every new offering of a specification component-only, untick **New offerings sellable on their own?** on the specification. This only pre-fills new offerings; existing offerings keep their own setting. The seeded GIX components stay sellable because the demo also quotes them on their own; the ACME **ONT** is seeded as component-only.

### Step 1.5 — Verify the Bundle Tree (optional)

Open your browser console or use curl:

```
GET /api/cpq/bundle-tree?offeringId=<BUNDLE_OFFERING_ID>
```

You should see a JSON with `tree` (slots with components) and `validation` (completeness check).

---

## Part 2 — Use the Bundle in a Quote

### Step 2.1 — Create a New Quote

1. Sidebar → **CPQ** → **CPQ Quotes**
2. Click **"+ New Quote"**
3. Select a customer from the modal
4. Redirected to quote detail page (status: **new**)

### Step 2.2 — Add the Bundle Offering to the Quote

1. Click **"Add Offering"**. The list shows only offerings that are sellable on their own; component-only offerings are added through the bundle (Step 2.3)
2. In the list, find **"GIX Connectivity Bundle — Standard"**
3. Click on it
4. The configure panel appears — since the bundle spec has no attributes, just set **Quantity = 1**
5. Click **"Add to Quote"**
6. The bundle line appears in the summary **with a child line for every default component** (Default? = Yes): in the seeded bundle, Access Port and Internet Peering

> A slot group never gets more defaults than its maximum. A default component with required attributes is added incomplete: open it and fill them in.

**Slot rules.** Expand the bundle line to see its slots. A required slot group with too few components (or one over its maximum) shows its counter in red with an **incomplete** tag, the bundle line is not configured, and the quote stays **incomplete** with an error such as `V-QBUN-1: Access Port requires at least 1 component(s) (0 selected)`. A child line whose offering is not a component of the bundle gets `V-QBUN-3`. A quote with such errors cannot be converted to an order (`422 BUNDLE_INCOMPLETE`). Conversion is also refused (`422 V-QLINE-1`) for a top-level line whose offering was made component-only after it was quoted; Amend / Renew changes to existing subscription items are not affected.

> The check uses the result of the quote's last change. If you change a bundle's slots or components in the catalog, open quotes are re-checked the next time they are edited or recalculated (**Recalculate** button). Amend / Renew quotes of subscriptions sold under an older bundle shape are not held to the new slot minimums.

### Step 2.3 — Add or Change Child Lines (Bundle Components)

Default components are already on the quote (Step 2.2). To add optional ones, use the bundle line's **"Add Component"** button (+ icon), or the **+ <offering>** buttons in each slot.

1. On the quote summary, find the **GIX Connectivity Bundle** line — it has a purple **bundle** badge and shows "0 components"
2. Click the **+** (Add Component) button on the bundle line
3. A blue banner confirms you are adding a component to the bundle
4. In the offering browser, select **"Access Port — Equinix LD5"**
5. Configure the offering (e.g. `data_centre: equinix-ld5`, `port_size: 10G`) and click **"Add to Quote"**
6. The child line now appears **nested under the bundle** when you expand it (click the chevron)

Repeat for more components:
- **Internet Peering** — click **+** on the bundle line again, select the offering, configure `bandwidth_mb`, add
- **Cloud Connect** — same flow

> The UI automatically sends `parentLineId` to the API, so child lines are properly linked to the bundle parent. Bundle lines show the component count and child lines render indented under the parent.

> When you remove a bundle line, all its child components are also removed automatically.

### Step 2.4 — Recalculate Pricing

1. Click the **"Recalculate"** button (refresh icon, top right)
2. The Pricing Summary updates with NRC and MRC totals from all lines
3. Expand any line item to see charge breakdown details

### Step 2.5 — Progress the Quote to "Accepted"

1. Click the **status badge** → **"Ready"**
2. Click the status badge again → **"With Customer"**
3. Click the status badge again → **"Accepted"**
4. The green **"Convert to Order"** button appears

### Step 2.6 — Convert to Order

1. Click **"Convert to Order"**
2. You are redirected to the new order detail page
3. Verify all line items from the quote appear in the order

### Step 2.7 — Activate the Order

1. Click the green **"Activate Order"** button
2. Status changes to **active**
3. Green banner: "Order activated on [date]. Inventory items have been created."

### Step 2.8 — Verify the Subscription

1. Click **"View Inventory →"** in the green banner
2. Or: sidebar → **Customers** → **Customer Inventory**
3. Find the new subscription — it contains:

| What | Description |
|---|---|
| **Subscription** | Named after the offerings on the order |
| **Subscription Items** | One per line with MRC charges (Access Port monthly fee, Internet Peering bandwidth fee, etc.) |
| **Assets** | One per line with NRC charges (setup fees) |

4. Click on the subscription to see all items with their configurations and charges

---

## Part 3 — API Quick Reference

### Bundle Definition

```
GET    /api/cpq/bundle-slots?specId=<ID>
POST   /api/cpq/bundle-slots
PUT    /api/cpq/bundle-slots
DELETE /api/cpq/bundle-slots

GET    /api/cpq/offering-components?offeringId=<ID>
POST   /api/cpq/offering-components
PUT    /api/cpq/offering-components
DELETE /api/cpq/offering-components

GET    /api/cpq/bundle-tree?offeringId=<ID>
```

### Quoting with Bundles

```
POST   /api/cpq/quotes                        { customerId }
POST   /api/cpq/quotes/<id>/items              { offeringId, configuration, quantity, expandBundleDefaults: true }
POST   /api/cpq/quotes/<id>/items              { offeringId, configuration, parentLineId }
POST   /api/cpq/quotes/<id>/recalculate        { save: true }
POST   /api/cpq/quotes/<id>/status            { targetStatus: "ready" }
POST   /api/cpq/quotes/<id>/status            { targetStatus: "with_customer" }
POST   /api/cpq/quotes/<id>/status            { targetStatus: "accepted" }
POST   /api/cpq/orders                         { quoteId: "<cpq-config-id>" }
POST   /api/cpq/orders/<id>/activate           {}
```

---

## Flow Summary

```
Part 1 (Verify / Define the bundle — seed data creates all of this):
  1.1  Specifications → Verify/Create → specType = bundle
  1.2  Bundle Slots tab → Verify/Add slots pointing to child specs
  1.3  Offerings → Verify/Create → offeringType = bundle (a new one is saved as draft)
  1.4  Components tab → Verify/Link child offerings to slots
       → Edit → Lifecycle Status = active (V-OFF-8: only once every required
         slot group has a component; earlier it is refused)

Part 2 (Use in a quote):
  2.1  CPQ Quotes → New Quote → select customer
  2.2  Add Offering → select bundle offering → Add to Quote
  2.3  Add child offerings (via API with parentLineId, or via UI as independent items)
  2.4  Recalculate pricing
  2.5  Status: new → ready → with_customer → accepted
  2.6  Convert to Order
  2.7  Activate Order → inventory created
  2.8  Customer Inventory → verify subscription with items
```
