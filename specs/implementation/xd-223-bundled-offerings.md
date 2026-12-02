# XD-223: Bundled Offerings — Implementation Spec

**Status**: Implemented
**Last synced with code**: 2026-12-02, fix/cpq-orphaned-rows-cleanup

## Summary

Extend the **Product Specification & Offering** model (XD-187) to support **bundled products** — offerings that group multiple component offerings into a single sellable package. This builds on the existing spec/offering separation: a **bundle specification** defines the structural blueprint (what slots exist, what component specs can fill them), while a **bundle offering** defines the commercial package (which specific component offerings are available in each slot, with bundle-level pricing).

The bundle concept is recursive: a component offering within a bundle can itself be a bundle, enabling multi-level hierarchies (e.g. TV Channel Packs → TV Plan → Triple Play).

Additionally, this spec introduces the **`is_assetizable`** flag on `CpqProductSpecification`, indicating whether a product creates an asset record during fulfilment. This enables decomposition of a single bundled quote line into a mix of subscription items and assets.

> **Domain parent**: Product (see `specs/domains/product.md`)
> **Blueprint ref**: `specs/blueprint.md` — Domain #1
> **Dependencies**: XD-187 (Product Specification & Offering), XD-201 (Quoting), XD-215 (Customer Inventory)
> **Existing implementation**: `packages/cpq/src/modules/cpq/data/entities.ts`, `packages/cpq/src/modules/cpq/services/cpqProductService.ts`, `packages/cpq/src/modules/cpq/services/cpqBundleService.ts`
> **Out of scope**: Bundle-level wizard UI (Workflow domain concern), bundle pricing optimization (e.g. automatic best-price selection across slot alternatives), bundle-to-order conversion logic

---

## Motivation

### Current State

The product model supports **structural relationships** between specifications (`parent_child`, `requires`, `excludes` via `CpqProductRelationship`) and **individual offerings** as sellable configurations of a single specification. However, there is no way to:

1. **Package multiple offerings into a single sellable unit** — a sales rep must manually add each component product to a quote and rely on relationships for validation. There is no catalog-level concept of "this is a package you can sell."

2. **Define slot-based composition** — the current `parent_child` relationship says "product A can contain product B" but doesn't express "this bundle has an internet slot where you pick one of three options." The selection logic is implicit.

3. **Apply bundle-level commercial terms** — bundle discounts, setup fees, or special pricing that applies to the package as a whole (not to individual components) has no home in the current model.

4. **Control asset vs subscription decomposition** — when a bundle contains both service components (subscription items) and physical/logical components (assets), there is no flag to drive this distinction during fulfilment.

### Why This Matters

| Capability | Telco (Triple Play) | ISP (Internet + Device) | CPaaS (Communication Suite) |
|---|---|---|---|
| **Bundle composition** | Internet + TV + Phone as one offer | Internet plan + Router/Mesh as one offer | Voice API + SMS API + Phone Numbers as one offer |
| **Slot alternatives** | Pick 1 of 3 TV packages | Pick 1 of 2 router models | Pick 1-N phone number types |
| **Multi-level nesting** | TV Plan itself bundles base + add-on channel packs | — | Communication Suite bundles individual API products |
| **Asset decomposition** | Set-top box → asset; Internet line → subscription item | Router → asset; Internet plan → subscription item | Phone numbers → subscription items; SIM cards → assets |
| **Bundle pricing** | Bundle discount: -15% when all three components selected | Free router with 24-month commitment | Volume discount across all APIs in the suite |

Without bundled offerings, each of these scenarios requires custom quoting logic. With them, they are purely configuration.

---

## Data Model

### Extended Entities

#### 1. CpqProductSpecification (extended)

Add `spec_type` and `is_assetizable` fields.

**New columns**:

| Column | Type | Nullable | Default | Description |
|--------|------|----------|---------|-------------|
| `spec_type` | text | no | `'simple'` | Enum: `simple`, `bundle`. Determines whether this spec has bundle slots. |
| `is_assetizable` | boolean | no | `false` | Whether fulfilment creates an asset record for products of this spec. When `false`, fulfilment creates a subscription item. |

**Migration**: All existing specifications get `spec_type = 'simple'` and `is_assetizable = false`.

---

#### 2. CpqProductOffering (extended)

Add `offering_type` field.

**New columns**:

| Column | Type | Nullable | Default | Description |
|--------|------|----------|---------|-------------|
| `offering_type` | text | no | `'simple'` | Enum: `simple`, `bundle`. Must match the referenced specification's `spec_type`. |

**Changed columns**:

| Column | Change | Description |
|--------|--------|-------------|
| `spec_id` | Remains required | For `bundle` offerings, references a `bundle`-type specification. |
| `design_time_values` | No change | Bundle offerings can have their own design-time values (e.g. bundle tier, contract term). |

**Migration**: All existing offerings get `offering_type = 'simple'`.

---

### New Entities

#### 3. CpqBundleSlot

Defines a **slot** within a bundle specification — a structural position that must be filled by a component from a specific target specification. Slots are the blueprint-level building blocks of a bundle; they define what goes into the bundle, not how it's sold.

**Table**: `cpq_bundle_slots`

| Column | Type | Nullable | Default | Description |
|--------|------|----------|---------|-------------|
| `id` | uuid | no | `gen_random_uuid()` | Primary key |
| `organization_id` | uuid | no | | Tenant scope |
| `tenant_id` | uuid | no | | Tenant scope |
| `spec_id` | uuid | no | | FK to `CpqProductSpecification.id` (must be `spec_type = 'bundle'`) |
| `target_spec_id` | uuid | no | | FK to `CpqProductSpecification.id` — which spec can fill this slot |
| `component_group` | text | no | | Slot group identifier (e.g. `internet`, `tv`, `phone`, `device`). Slots with the same `component_group` on the same spec form an alternative set. |
| `name` | text | no | | Display name (e.g. "Internet Component", "TV Package") |
| `description` | text | yes | null | |
| `cardinality_min` | integer | no | 0 | Minimum selections required from this slot group |
| `cardinality_max` | integer | yes | null | Maximum selections from this slot group (null = unlimited) |
| `sort_order` | integer | no | 0 | Display ordering |
| `is_active` | boolean | no | true | Soft toggle |
| `metadata` | jsonb | yes | null | Extensibility bag |
| `created_at` | timestamptz | no | now | |
| `updated_at` | timestamptz | no | now | |
| `deleted_at` | timestamptz | yes | | Soft delete |

**Indexes**:

| Index | Columns | Type | Purpose |
|-------|---------|------|---------|
| `cpq_bundle_slot_spec_idx` | `organization_id, tenant_id, spec_id` | B-tree | All slots for a bundle spec |
| `cpq_bundle_slot_target_idx` | `organization_id, tenant_id, target_spec_id` | B-tree | Find which bundles accept a given spec |
| `cpq_bundle_slot_group_idx` | `organization_id, tenant_id, spec_id, component_group` | B-tree | Group-level queries |

**Cardinality semantics**: Cardinality is defined **per component group**, not per individual slot row. When multiple slots share the same `component_group`, the cardinality applies across the group. For example:

```
Spec: "Triple Play" (bundle)
  Slot A: component_group="tv", target_spec="TV Basic Spec",    cardinality_min=1, max=1
  Slot B: component_group="tv", target_spec="TV Premium Spec",  cardinality_min=1, max=1
```

This means: from the "tv" group, pick exactly 1 offering (from either the TV Basic or TV Premium spec). The cardinality values must be consistent across slots in the same group — validation enforces this (V-SLOT-3).

---

#### 4. CpqOfferingComponent

Links a **bundle offering** to the specific **component offerings** available in each slot. This is the commercial layer — it narrows the blueprint-level slots to concrete purchasable offerings.

**Table**: `cpq_offering_components`

| Column | Type | Nullable | Default | Description |
|--------|------|----------|---------|-------------|
| `id` | uuid | no | `gen_random_uuid()` | Primary key |
| `organization_id` | uuid | no | | Tenant scope |
| `tenant_id` | uuid | no | | Tenant scope |
| `offering_id` | uuid | no | | FK to `CpqProductOffering.id` (must be `offering_type = 'bundle'`) |
| `slot_id` | uuid | no | | FK to `CpqBundleSlot.id` — ties back to the structural blueprint |
| `child_offering_id` | uuid | no | | FK to `CpqProductOffering.id` — the specific component offering. Can itself be a bundle offering (recursive). |
| `is_default` | boolean | no | false | Whether this component is pre-selected when the bundle is added to a quote |
| `sort_order` | integer | no | 0 | Display ordering within the slot group |
| `is_active` | boolean | no | true | Soft toggle |
| `metadata` | jsonb | yes | null | Extensibility bag |
| `created_at` | timestamptz | no | now | |
| `updated_at` | timestamptz | no | now | |
| `deleted_at` | timestamptz | yes | | Soft delete |

**Indexes**:

| Index | Columns | Type | Purpose |
|-------|---------|------|---------|
| `cpq_off_comp_offering_idx` | `organization_id, tenant_id, offering_id` | B-tree | All components for a bundle offering |
| `cpq_off_comp_slot_idx` | `organization_id, tenant_id, offering_id, slot_id` | B-tree | Components for a specific slot |
| `cpq_off_comp_child_idx` | `organization_id, tenant_id, child_offering_id` | B-tree | Find which bundles include a given offering |
| `cpq_off_comp_unique` | `organization_id, tenant_id, offering_id, child_offering_id` | Unique | No duplicate child offerings in the same bundle |

---

### Entity Relationship Diagram

```
CpqProductSpecification
  │
  ├── spec_type: 'simple'                      (existing — leaf product)
  │     └── is_assetizable: true/false          (NEW — drives fulfilment decomposition)
  │
  └── spec_type: 'bundle'                       (NEW — container product)
        │
        ├── 1:N → CpqBundleSlot                (NEW — structural blueprint)
        │           ├── component_group: "internet"
        │           ├── target_spec_id → CpqProductSpecification (what spec fills this slot)
        │           └── cardinality_min/max (per group)
        │
        └── 1:N → CpqProductOffering (offering_type: 'bundle')
                    │
                    ├── design_time_values       (bundle-level design-time attributes)
                    ├── 1:N → CpqProductCharge   (bundle-level charges — discounts, fees)
                    │
                    └── 1:N → CpqOfferingComponent  (NEW — commercial composition)
                              ├── slot_id → CpqBundleSlot
                              ├── child_offering_id → CpqProductOffering (simple or bundle — recursive)
                              └── is_default, sort_order
```

**Full hierarchy example — Triple Play**:

```
CpqProductSpecification: "Triple Play" (bundle)
  ├── CpqBundleSlot: group="internet", target_spec="Internet Service",  min=1, max=1
  ├── CpqBundleSlot: group="tv",       target_spec="TV Plan",          min=1, max=1
  └── CpqBundleSlot: group="phone",    target_spec="Phone Line",       min=0, max=1
                                                      │
CpqProductSpecification: "TV Plan" (bundle)            │ (target_spec for "tv" slot)
  ├── CpqBundleSlot: group="base",  target_spec="TV Base Package",    min=1, max=1
  └── CpqBundleSlot: group="addon", target_spec="TV Channel Pack",    min=0, max=null

CpqProductSpecification: "Internet Service" (simple, is_assetizable=false)
CpqProductSpecification: "TV Base Package"  (simple, is_assetizable=false)
CpqProductSpecification: "TV Channel Pack"  (simple, is_assetizable=false)
CpqProductSpecification: "Phone Line"       (simple, is_assetizable=false)
CpqProductSpecification: "Router"           (simple, is_assetizable=true)  ← creates asset

CpqProductOffering: "Triple Play Gold" (bundle, spec="Triple Play")
  ├── charges: [ { code: "bundle_discount", chargeType: "mrc", fixedPrice: -15.00 } ]
  ├── CpqOfferingComponent: slot="internet" → "Internet 500Mbps" (isDefault=true)
  ├── CpqOfferingComponent: slot="internet" → "Internet 1Gbps"
  ├── CpqOfferingComponent: slot="tv"       → "TV Premium Plan" (bundle offering, isDefault=true)
  ├── CpqOfferingComponent: slot="phone"    → "Phone Basic"
  └── CpqOfferingComponent: slot="phone"    → "Phone Unlimited" (isDefault=true)

CpqProductOffering: "TV Premium Plan" (bundle, spec="TV Plan")
  ├── CpqOfferingComponent: slot="base"  → "Premium Base Channels" (isDefault=true)
  ├── CpqOfferingComponent: slot="addon" → "Sports Pack"
  ├── CpqOfferingComponent: slot="addon" → "Movie Pack"
  └── CpqOfferingComponent: slot="addon" → "Kids Pack"
```

---

## Quote Integration

### Hierarchical Quote Lines

When a bundle offering is added to a quote, it produces a **tree of quote lines**: one parent line for the bundle, plus child lines for each selected component. This uses the existing `parent_line_id` field on `CpqQuoteLineConfiguration` (XD-201).

```
SalesQuoteLine: "Triple Play Gold"                    ← bundle line
  CpqQuoteLineConfiguration:
    offering_id: "Triple Play Gold" (bundle)
    parent_line_id: null
    charges: [ bundle_discount: -$15.00/mo ]
    nrc_total: 0, mrc_total: -15.00
    │
    ├── SalesQuoteLine: "Internet 500Mbps"            ← component line
    │   CpqQuoteLineConfiguration:
    │     offering_id: "Internet 500Mbps"
    │     parent_line_id: → "Triple Play Gold" line
    │     configuration: { bandwidth: "500", region: "eu-west" }
    │     charges: [ mrc: $49.99/mo ]
    │     nrc_total: 0, mrc_total: 49.99
    │
    ├── SalesQuoteLine: "TV Premium Plan"             ← nested bundle line
    │   CpqQuoteLineConfiguration:
    │     offering_id: "TV Premium Plan" (bundle)
    │     parent_line_id: → "Triple Play Gold" line
    │     charges: []
    │     nrc_total: 0, mrc_total: 0
    │     │
    │     ├── SalesQuoteLine: "Premium Base Channels"
    │     │   CpqQuoteLineConfiguration:
    │     │     parent_line_id: → "TV Premium Plan" line
    │     │     charges: [ mrc: $29.99/mo ]
    │     │
    │     └── SalesQuoteLine: "Sports Pack"
    │         CpqQuoteLineConfiguration:
    │           parent_line_id: → "TV Premium Plan" line
    │           charges: [ mrc: $9.99/mo ]
    │
    └── SalesQuoteLine: "Phone Unlimited"             ← component line
        CpqQuoteLineConfiguration:
          offering_id: "Phone Unlimited"
          parent_line_id: → "Triple Play Gold" line
          charges: [ mrc: $19.99/mo ]
```

**Total roll-up**: Bundle line totals are the sum of own charges plus all descendant line totals.
- TV Premium Plan MRC: $29.99 + $9.99 = $39.98
- Triple Play Gold MRC: -$15.00 (own) + $49.99 + $39.98 + $19.99 = **$94.96**

### New Column on CpqQuoteLineConfiguration

| Column | Type | Nullable | Default | Description |
|--------|------|----------|---------|-------------|
| `slot_id` | uuid | yes | null | FK to `CpqBundleSlot.id`. Set on component lines to identify which slot they fill. `null` for top-level or non-bundle lines. |

This enables validation: the quoting domain can check that all required slots are filled and cardinality constraints are met.

### Add-to-Quote Flow

When a user adds a bundle offering to a quote:

1. **Create bundle line** — a `SalesQuoteLine` + `CpqQuoteLineConfiguration` for the bundle offering itself.
2. **Auto-expand defaults** — for each slot group, create component lines for offerings marked `isDefault = true`. Each component line gets `parent_line_id` pointing to the bundle line and `slot_id` pointing to the relevant slot.
3. **Recursive expansion** — if a default component is itself a bundle, repeat steps 1-2 for that nested bundle (its line becomes child of the parent bundle line).
4. **User customisation** — the user can swap component offerings within a slot (replace "Internet 500Mbps" with "Internet 1Gbps"), add optional components, or remove optional components. Each swap/add/remove updates the relevant child lines.
5. **Validate slot constraints** — after any change, validate that all slot group cardinality constraints are met across the bundle hierarchy.
6. **Price** — each component line is priced independently via its offering's charges. Bundle-level charges are priced on the bundle line. Totals roll up.

### Bundle Validation Rules (Quote-Time)

| Rule | Description |
|------|-------------|
| V-QBUN-1 | Every required slot group (`cardinality_min >= 1`) in the bundle spec must have at least `cardinality_min` component lines. |
| V-QBUN-2 | No slot group may have more than `cardinality_max` component lines (if `cardinality_max` is set). |
| V-QBUN-3 | Each component line's `offering_id` must be listed as a `CpqOfferingComponent` of the parent bundle offering for the corresponding slot. |
| V-QBUN-4 | Nested bundles must independently satisfy their own slot constraints (recursive validation). |
| V-QBUN-5 | Component lines cannot exist without their parent bundle line. Deleting a bundle line cascades to all descendant lines. |

---

## Inventory / Fulfilment Integration

When a quote containing a bundle is accepted and provisioned, the bundle decomposes into inventory records based on `is_assetizable`:

```
CpqInventorySubscription: "SUB-2026-00123"
  │
  ├── CpqInventorySubscriptionItem: "Triple Play Gold"     ← bundle item (grouping)
  │     offering_id: "Triple Play Gold"
  │     parent_item_id: null
  │     charges: [ bundle_discount ]
  │     │
  │     ├── CpqInventorySubscriptionItem: "Internet 500Mbps"   ← is_assetizable=false → subscription item
  │     │     parent_item_id: → "Triple Play Gold" item
  │     │     configuration: { bandwidth: "500", region: "eu-west" }
  │     │     mrc_amount: 49.99
  │     │
  │     ├── CpqInventorySubscriptionItem: "TV Premium Plan"    ← nested bundle item
  │     │     parent_item_id: → "Triple Play Gold" item
  │     │     │
  │     │     ├── CpqInventorySubscriptionItem: "Premium Base Channels"
  │     │     │     parent_item_id: → "TV Premium Plan" item
  │     │     │
  │     │     └── CpqInventorySubscriptionItem: "Sports Pack"
  │     │           parent_item_id: → "TV Premium Plan" item
  │     │
  │     └── CpqInventorySubscriptionItem: "Phone Unlimited"
  │           parent_item_id: → "Triple Play Gold" item
  │
  └── CpqInventoryAsset: "Router Model A"                  ← is_assetizable=true → asset
        offering_id: "Router Model A"
        subscription_id: → "SUB-2026-00123"
        subscription_item_id: → relevant parent subscription item (if applicable)
        asset_type: "physical"
        status: "pending"
```

**Decomposition rules**:
- `is_assetizable = false` (default): component becomes a `CpqInventorySubscriptionItem` with `parent_item_id` mirroring the quote hierarchy.
- `is_assetizable = true`: component becomes a `CpqInventoryAsset`, linked to the subscription and optionally to the parent subscription item.
- Bundle offerings themselves (the grouping nodes) always become subscription items — they carry bundle-level charges and serve as hierarchy anchors.

---

## API Design

### Bundle Slot APIs

#### `GET /api/cpq/bundle-slots`

List bundle slots with filtering.

| Param | Type | Description |
|-------|------|-------------|
| `specId` | string | **Required**. Filter by bundle specification. |
| `componentGroup` | string | Filter by slot group. |

#### `GET /api/cpq/bundle-slots/:id`

Get a single slot with resolved target spec info.

**Response**:

```typescript
{
  id: string
  specId: string
  targetSpecId: string
  targetSpec: { id: string, code: string, name: string, specType: string }
  componentGroup: string
  name: string
  description: string | null
  cardinalityMin: number
  cardinalityMax: number | null
  sortOrder: number
}
```

#### `POST /api/cpq/bundle-slots`

Create a bundle slot.

```typescript
{
  specId: string                // Must reference a spec with spec_type='bundle'
  targetSpecId: string          // The spec that can fill this slot
  componentGroup: string        // Slot group identifier
  name: string
  description?: string
  cardinalityMin?: number       // Default: 0
  cardinalityMax?: number | null // Default: null (unlimited)
  sortOrder?: number
}
```

**Feature**: `cpq.specifications.manage`

#### `PUT /api/cpq/bundle-slots/:id`

Update. Cannot change `specId` or `targetSpecId` after creation.

#### `DELETE /api/cpq/bundle-slots/:id`

Soft-delete. Cannot delete if active offering components reference this slot. As built: 400 `SLOT_HAS_COMPONENTS` with the slot, component and bundle offering names (see As-built notes).

---

### Offering Component APIs

#### `GET /api/cpq/offering-components`

List offering components with filtering.

| Param | Type | Description |
|-------|------|-------------|
| `offeringId` | string | **Required**. Filter by bundle offering. |
| `slotId` | string | Filter by slot. |

#### `POST /api/cpq/offering-components`

Add a component offering to a bundle.

```typescript
{
  offeringId: string            // Must reference an offering with offering_type='bundle'
  slotId: string                // Must reference a CpqBundleSlot belonging to the offering's spec
  childOfferingId: string       // The component offering (simple or bundle)
  isDefault?: boolean           // Default: false
  sortOrder?: number
}
```

**Validation**:
- `childOfferingId` must reference an offering whose spec matches the slot's `target_spec_id` (V-COMP-2)
- No circular references: a bundle offering cannot appear as its own descendant (V-COMP-4)

**Feature**: `cpq.offerings.manage`

#### `PUT /api/cpq/offering-components/:id`

Update `isDefault`, `sortOrder`, `isActive`. Cannot change `offeringId`, `slotId`, or `childOfferingId`.

#### `DELETE /api/cpq/offering-components/:id`

Soft-delete.

---

### Extended Existing APIs

#### `GET /api/cpq/product-specifications/:id` (extended response)

Add to existing response:

```typescript
{
  // ... existing fields ...
  specType: 'simple' | 'bundle'
  isAssetizable: boolean

  // Only for bundle specs:
  slots?: Array<{
    id: string
    componentGroup: string
    name: string
    targetSpecId: string
    targetSpec: { id: string, code: string, name: string, specType: string }
    cardinalityMin: number
    cardinalityMax: number | null
    sortOrder: number
  }>
}
```

#### `GET /api/cpq/product-offerings/:id` (extended response)

Add to existing response:

```typescript
{
  // ... existing fields ...
  offeringType: 'simple' | 'bundle'

  // Only for bundle offerings:
  components?: Array<{
    id: string
    slotId: string
    slot: { id: string, componentGroup: string, name: string, cardinalityMin: number, cardinalityMax: number | null }
    childOfferingId: string
    childOffering: { id: string, code: string, name: string, offeringType: string, specId: string }
    isDefault: boolean
    sortOrder: number
  }>
}
```

#### `POST /api/cpq/product-specifications` (extended input)

Accept optional `specType` and `isAssetizable`:

```typescript
{
  // ... existing fields ...
  specType?: 'simple' | 'bundle'       // Default: 'simple'
  isAssetizable?: boolean              // Default: false
}
```

#### `POST /api/cpq/product-offerings` (extended input)

Accept optional `offeringType`:

```typescript
{
  // ... existing fields ...
  offeringType?: 'simple' | 'bundle'   // Default: 'simple'
}
```

**Validation**: `offeringType` must match the referenced spec's `specType` (V-OFF-7).

---

## Service Layer

### CpqBundleService

New service registered as `cpqBundleService` in the Awilix DI container (scoped lifetime).

```typescript
interface CpqBundleService {
  // --- Bundle Slots ---

  /** List slots for a bundle specification. */
  getSlots(specId: string, scope: TenantScope): Promise<BundleSlotResult[]>

  /** Get a single slot with resolved target spec. */
  getSlot(slotId: string, scope: TenantScope): Promise<BundleSlotResult>

  /** Create a bundle slot. Validates spec is bundle type. */
  createSlot(input: CreateBundleSlotInput, scope: TenantScope): Promise<BundleSlotResult>

  /** Update a bundle slot. */
  updateSlot(slotId: string, input: UpdateBundleSlotInput, scope: TenantScope): Promise<BundleSlotResult>

  /** Delete a bundle slot. Validates no active components reference it. */
  deleteSlot(slotId: string, scope: TenantScope): Promise<void>

  // --- Offering Components ---

  /** List components for a bundle offering, grouped by slot. */
  getComponents(offeringId: string, scope: TenantScope): Promise<OfferingComponentResult[]>

  /** Add a component offering to a bundle. Validates slot/spec compatibility. */
  addComponent(input: AddOfferingComponentInput, scope: TenantScope): Promise<OfferingComponentResult>

  /** Update a component (isDefault, sortOrder). */
  updateComponent(componentId: string, input: UpdateOfferingComponentInput, scope: TenantScope): Promise<OfferingComponentResult>

  /** Remove a component from a bundle. */
  removeComponent(componentId: string, scope: TenantScope): Promise<void>

  // --- Bundle Resolution ---

  /** Resolve the full bundle tree for an offering (recursive). Used by quoting to expand defaults. */
  resolveBundleTree(offeringId: string, scope: TenantScope): Promise<BundleTreeNode>

  /** Validate that a bundle offering has valid components for all required slots. */
  validateBundleCompleteness(offeringId: string, scope: TenantScope): Promise<ValidationResult>

  /** Check for circular references in bundle hierarchy. */
  detectCircularReference(offeringId: string, childOfferingId: string, scope: TenantScope): Promise<boolean>
}

interface BundleTreeNode {
  offeringId: string
  offeringCode: string
  offeringName: string
  offeringType: 'simple' | 'bundle'
  specId: string
  specType: 'simple' | 'bundle'
  isAssetizable: boolean
  charges: CpqProductCharge[]
  slots: Array<{
    slotId: string
    componentGroup: string
    name: string
    cardinalityMin: number
    cardinalityMax: number | null
    components: Array<{
      componentId: string
      childOffering: BundleTreeNode  // Recursive
      isDefault: boolean
      sortOrder: number
    }>
  }>
}
```

### Changes to Existing Services

#### CpqQuotingService (extended)

- **`addBundleToQuote(quoteId, offeringId, options?)`**: New method. Calls `resolveBundleTree()`, creates the bundle line + default component lines (recursive), returns the full line tree.
- **`swapComponent(quoteLineId, newOfferingId)`**: New method. Replaces a component line within a bundle. Validates the new offering is a valid component for the slot. Re-prices.
- **`addOptionalComponent(parentLineId, slotId, offeringId)`**: New method. Adds an optional component to a bundle. Validates cardinality.
- **`removeComponent(quoteLineId)`**: New method. Removes a component from a bundle. Validates cardinality_min is still satisfied.
- **`validateQuote()`**: Extended to recursively validate bundle slot constraints (V-QBUN-1 through V-QBUN-5).
- **`priceQuote()`**: Extended to roll up totals from component lines to bundle lines.

#### CpqInventoryService (extended)

- **`provisionFromOrder()`**: Extended to decompose bundle quote lines into subscription items and assets based on `is_assetizable`. Maintains parent-child hierarchy via `parent_item_id`.

---

## Validation Rules

### Specification Validation (extended)

| Rule | Description | Status |
|------|-------------|--------|
| V-SPEC-5 | `spec_type` cannot be changed after creation if offerings or slots exist. | Enforced; also counts slots of other bundles that target the spec (decided 2026-12-01) |
| V-SPEC-6 | A `simple` spec cannot have bundle slots. | Enforced through V-SLOT-1 and V-SPEC-5 |

### Bundle Slot Validation

| Rule | Description |
|------|-------------|
| V-SLOT-1 | `spec_id` must reference a spec with `spec_type = 'bundle'`. |
| V-SLOT-2 | `target_spec_id` must reference an active `CpqProductSpecification`. |
| V-SLOT-3 | All slots in the same `component_group` on the same spec must have identical `cardinality_min` and `cardinality_max` values. |
| V-SLOT-4 | `cardinality_min` must be >= 0. |
| V-SLOT-5 | `cardinality_max` must be >= `cardinality_min` if set. |
| V-SLOT-6 | `target_spec_id` must not equal `spec_id` (no self-referencing slots). |
| V-SLOT-7 | No circular slot chains: if spec A has a slot targeting spec B (bundle), and spec B has a slot targeting spec A, validation fails. |

### Offering Component Validation

| Rule | Description |
|------|-------------|
| V-COMP-1 | `offering_id` must reference an offering with `offering_type = 'bundle'`. |
| V-COMP-2 | `child_offering_id`'s spec must match the slot's `target_spec_id`. |
| V-COMP-3 | `slot_id` must belong to the bundle offering's specification (`offering.spec_id = slot.spec_id`). |
| V-COMP-4 | No circular references: the `child_offering_id` (and its descendants if it's a bundle) must not include the parent `offering_id`. |
| V-COMP-5 | No duplicate: same `(offering_id, child_offering_id)` pair cannot exist twice. |

### Offering Validation (extended)

| Rule | Description | Status |
|------|-------------|--------|
| V-OFF-7 | `offering_type` must match the spec's `spec_type`. A `bundle` offering must reference a `bundle` spec. | Enforced |
| V-OFF-8 | A bundle offering should have components for all required slot groups (`cardinality_min >= 1`) before it can transition to `active` lifecycle status. | Enforced on the transition, and on component removal and required-slot changes while a bundle is `active` (decided 2026-12-01, see As-built notes) |

---

## ACL / Feature Flags

No new feature flags required. Bundle slots use `cpq.specifications.manage` (they're part of the spec blueprint). Offering components use `cpq.offerings.manage` (they're part of the offering's commercial configuration). This is consistent with the spec/offering separation principle.

---

## Migration Strategy

### Phase 1: Schema (non-breaking)

1. Add `spec_type` column to `cpq_product_specifications` (default `'simple'`)
2. Add `is_assetizable` column to `cpq_product_specifications` (default `false`)
3. Add `offering_type` column to `cpq_product_offerings` (default `'simple'`)
4. Create `cpq_bundle_slots` table
5. Create `cpq_offering_components` table
6. Add `slot_id` column to `cpq_quote_line_configurations` (nullable)

### Phase 2: Service + API deployment

1. Deploy `CpqBundleService` + registration in DI
2. Deploy bundle slot and offering component APIs
3. Extend specification and offering APIs with new fields
4. Extend quoting service with bundle operations

### Phase 3: Inventory integration

1. Extend `provisionFromOrder()` with `is_assetizable` decomposition logic

No data backfill is needed — all existing data is `simple` type by default.

---

## File Changes Summary

| File | Action | Description |
|------|--------|-------------|
| `packages/cpq/src/modules/cpq/data/entities.ts` | Modify | Add `CpqBundleSlot`, `CpqOfferingComponent`. Extend `CpqProductSpecification` (specType, isAssetizable) and `CpqProductOffering` (offeringType). (`slotId` on `CpqQuoteLineConfiguration` was dropped, see As-built notes.) |
| `packages/cpq/src/modules/cpq/data/validators.ts` | Modify | Add Zod schemas for new entities. Extend existing spec/offering schemas. |
| `packages/cpq/src/modules/cpq/services/cpqBundleService.ts` | Create | Bundle slot CRUD, offering component CRUD, bundle tree resolution, circular reference detection. |
| `packages/cpq/src/modules/cpq/api/bundle-slots/route.ts` | Create | Bundle slot CRUD APIs. |
| `packages/cpq/src/modules/cpq/api/offering-components/route.ts` | Create | Offering component CRUD APIs. |
| `packages/cpq/src/modules/cpq/api/product-specifications/route.ts` | Modify | Extend responses with `specType`, `isAssetizable`, `slots`. |
| `packages/cpq/src/modules/cpq/api/product-offerings/route.ts` | Modify | Extend responses with `offeringType`, `components`. |
| `packages/cpq/src/modules/cpq/services/cpqQuotingService.ts` | Modify | Add bundle-to-quote expansion, component swap/add/remove, bundle validation, total roll-up. |
| `packages/cpq/src/modules/cpq/services/cpqInventoryService.ts` | Modify | Extend provisioning with `is_assetizable` decomposition. |
| `packages/cpq/src/modules/cpq/di.ts` | Modify | Register `cpqBundleService`. |
| `packages/cpq/src/modules/cpq/migrations/Migration20260412000000_cpq_bundled_offerings.ts` | Create | Schema changes (new tables + new columns). |

---

## Design Decisions

### DD-BUN-1: Bundle concept lives on both specification and offering

A `bundle` is not just an offering concern — it's a structural concept that spans both layers:
- **Specification** (blueprint): defines the slots — what types of products belong in the bundle and their cardinality.
- **Offering** (commercial): selects specific offerings for each slot and adds bundle-level charges.

This mirrors the existing pattern: specification defines *what* (attributes, relationships), offering defines *how it's sold* (design-time values, charges). Bundles extend this same separation.

### DD-BUN-2: Single `targetSpecId` per slot

Each slot references one target specification. If a slot should accept products from multiple specs (e.g. both "Router" and "Mesh System"), model them as separate optional slots within the same or different component groups. Use existing `CpqProductRelationship.excludes` for mutual exclusion if needed. This keeps the slot model simple; a many-to-many (slot ↔ spec) can be introduced later as a non-breaking enhancement if required.

### DD-BUN-3: Cardinality is per component group, not per slot row

Multiple slots can share the same `component_group`. The cardinality applies to the group as a whole: "pick 1-3 from this group of alternatives." This avoids needing a separate grouping entity while supporting the common "pick one from N options" pattern.

### DD-BUN-4: Recursive bundles via self-referencing offerings

A `CpqOfferingComponent.child_offering_id` can point to another bundle offering. This enables multi-level composition (Triple Play → TV Plan → Channel Packs) without any special-case handling — the same resolution and validation logic applies at every level. Circular reference detection (V-COMP-4, V-SLOT-7) prevents infinite recursion.

### DD-BUN-5: Bundle line + component lines in quotes (hierarchical)

When added to a quote, a bundle creates a parent `SalesQuoteLine` for itself and child lines for each selected component. This provides:
- Full visibility into bundle composition on the quote document.
- Per-component pricing, configuration, and validation.
- Clean decomposition into subscription items and assets during fulfilment.
- Bundle-level charges (discounts, fees) on the parent line.

The alternative (single line with components as nested JSONB) was rejected because it loses per-component granularity needed for `is_assetizable` decomposition and individual component pricing.

### DD-BUN-6: `is_assetizable` on specification, not offering

The asset/subscription distinction is a characteristic of *what the product is* (blueprint concern), not *how it's sold* (commercial concern). A router is always a physical asset regardless of which offering bundles it. Therefore `is_assetizable` lives on `CpqProductSpecification`.

### DD-BUN-7: No bundle-level `CpqProductRelationship` changes

The existing `CpqProductRelationship` entity remains unchanged. Bundle composition is modelled via slots + components, not via relationships. Relationships continue to express structural constraints (`requires`, `excludes`, `parent_child`) that apply regardless of bundling. The two mechanisms are complementary:
- Slots define "what's inside the bundle."
- Relationships define "what else is needed/excluded across the broader quote."

---

## Examples

### Example 1: Triple Play (Telco)

**Specifications**:

| Spec | Type | Assetizable | Description |
|------|------|-------------|-------------|
| `triple-play` | bundle | false | Top-level bundle |
| `internet-service` | simple | false | Broadband internet |
| `tv-plan` | bundle | false | TV plan (itself a bundle) |
| `tv-base-package` | simple | false | Base channel package |
| `tv-channel-pack` | simple | false | Add-on channel pack |
| `phone-line` | simple | false | Landline phone |
| `set-top-box` | simple | **true** | Physical set-top box → asset |

**Bundle slots**:

| Bundle Spec | Group | Target Spec | Min | Max |
|---|---|---|---|---|
| `triple-play` | `internet` | `internet-service` | 1 | 1 |
| `triple-play` | `tv` | `tv-plan` | 1 | 1 |
| `triple-play` | `phone` | `phone-line` | 0 | 1 |
| `triple-play` | `hardware` | `set-top-box` | 0 | 3 |
| `tv-plan` | `base` | `tv-base-package` | 1 | 1 |
| `tv-plan` | `addon` | `tv-channel-pack` | 0 | null |

**Offerings & components**: Triple Play Gold bundles Internet 500, TV Premium Plan, and optionally Phone + set-top boxes. TV Premium Plan bundles Premium Base + optional Sports/Movie/Kids packs.

### Example 2: Internet + Device (ISP)

**Specifications**:

| Spec | Type | Assetizable | Description |
|------|------|-------------|-------------|
| `internet-device-bundle` | bundle | false | Internet + device package |
| `internet-plan` | simple | false | Internet subscription |
| `router` | simple | **true** | Router hardware → asset |
| `mesh-system` | simple | **true** | Mesh WiFi system → asset |

**Bundle slots**:

| Bundle Spec | Group | Target Spec | Min | Max |
|---|---|---|---|---|
| `internet-device-bundle` | `internet` | `internet-plan` | 1 | 1 |
| `internet-device-bundle` | `device` | `router` | 0 | 1 |
| `internet-device-bundle` | `device` | `mesh-system` | 0 | 1 |

Note: Router and Mesh System are separate optional slots in the same `device` group. Since cardinality on the group is 0:1, the user can pick at most one device. If mutual exclusion is needed (must pick exactly one), adjust to min=1, max=1 or add an `excludes` relationship between the two specs.

### Example 3: Communication Suite (CPaaS)

**Specifications**:

| Spec | Type | Assetizable | Description |
|------|------|-------------|-------------|
| `comm-suite` | bundle | false | Communication API bundle |
| `voice-api` | simple | false | Voice API service |
| `sms-api` | simple | false | SMS API service |
| `phone-numbers` | simple | false | Phone number allocation |
| `sim-card` | simple | **true** | Physical SIM → asset |

**Bundle slots**:

| Bundle Spec | Group | Target Spec | Min | Max |
|---|---|---|---|---|
| `comm-suite` | `voice` | `voice-api` | 0 | 1 |
| `comm-suite` | `sms` | `sms-api` | 0 | 1 |
| `comm-suite` | `numbers` | `phone-numbers` | 1 | null |
| `comm-suite` | `hardware` | `sim-card` | 0 | null |

**Bundle offering**: "Enterprise Communication Suite" — includes Voice API, SMS API, at least 1 phone number allocation, optional SIM cards. Bundle-level charge: -10% volume discount on all component MRCs.

---

## Open Questions

1. **Bundle-level attributes**: Should bundle specifications support their own attributes (e.g. "bundle tier", "contract commitment")? The current design allows this via the existing `CpqProductAttribute` with `spec_id` pointing to the bundle spec. Design-time bundle attributes would flow into `CpqProductOffering.designTimeValues`, and run-time bundle attributes would be configured on the bundle's quote line. Is this sufficient, or do bundle attributes need special treatment? → Leaning towards: existing mechanism is sufficient.

2. **Component quantity override**: Should the quoting domain allow overriding the `quantity` of individual component lines within a bundle (e.g. 3× phone numbers within a Triple Play)? The current model supports this since each component is its own quote line with its own `quantity`. The question is whether the bundle spec should constrain component quantities separately from cardinality. → Leaning towards: defer, use cardinality for now.

3. **Bundle pricing strategies**: Beyond simple bundle-level charges (fixed discounts/fees), should we support percentage-based bundle discounts that automatically apply to component totals? This could be a price rule concern rather than a bundle concern. → Leaning towards: use `CpqPriceRule` with an `offeringId` scope for bundle-level pricing rules.

---

## Implementation Status

| Phase | Status | PR / commit | Date | Notes |
|---|---|---|---|---|
| 1. Schema | Implemented | 52540b6 (migrated from old repo), 41c8b6d (#25) | 2026-04-27 / 2026-05-09 | `packages/cpq/src/modules/cpq/migrations/Migration20260412000000_cpq_bundled_offerings.ts`; `slot_id` on quote lines dropped. `cpq_off_comp_unique` made partial (`WHERE deleted_at IS NULL`) in #131 (e7aa870, `Migration20261117120000_cpq_offering_components_partial_unique.ts`) |
| 2a. Bundle service + slot / component APIs | Implemented | 52540b6, 41c8b6d | 2026-04-27 | `services/cpqBundleService.ts`, `api/bundle-slots/route.ts`, `api/offering-components/route.ts`, `api/bundle-tree/route.ts`; tests `services/__tests__/cpqBundleService.test.ts`, `__integration__/TC-CPQ-004.spec.ts` |
| 2b. Quote integration: default expansion, V-QBUN-1..5 | Implemented | #131 (8d3429b, cfc020f, cccf4de) | 2026-11-17 | Built under [cpq bundle setup and quote completeness](../../.ai/specs/2026-11-17-cpq-bundle-setup-and-quote-completeness.md); tests `services/__tests__/quoteBundleExpansion.test.ts`, `validateBundleSlots.test.ts`, `__integration__/TC-CPQ-013.spec.ts` |
| Delegated decisions: V-OFF-8 on active bundles, V-SPEC-5 slot targets | Implemented | fix/cpq-catalog-decisions | 2026-12-01 | `services/cpqBundleService.ts` (`assertComponentLossKeepsBundleComplete`, `assertSlotChangeKeepsActiveBundlesComplete`), `lib/bundleSlotGroups.ts`, `services/cpqCatalogRulesService.ts`; routes `api/offering-components/route.ts`, `api/bundle-slots/route.ts`. Tests: `services/__tests__/cpqBundleService.test.ts`, `lib/__tests__/bundleSlotGroups.test.ts`, `services/__tests__/catalogRules.test.ts`, `api/__tests__/catalogRuleRoutes.test.ts` |
| Validation rules V-SPEC-5, V-OFF-8 | Implemented | fix/cpq-catalog-validation | 2026-12-01 | V-SPEC-5 in `services/cpqCatalogRulesService.ts` (`PUT /api/cpq/product-specifications`), V-OFF-8 in `cpqBundleService.assertBundleCanBeActive` (`POST` / `PUT /api/cpq/product-offerings`). Tests: `services/__tests__/catalogRules.test.ts`, `cpqBundleService.test.ts`, `api/__tests__/catalogRuleRoutes.test.ts`, `__integration__/TC-CPQ-013.spec.ts` |
| V-OFF-8 concurrency lock, deleted-child coverage, slot delete rules (V-OFF-8, `SLOT_HAS_COMPONENTS`), error params, slot toggle, dialogs | Implemented | fix/cpq-catalog-i18n-locks-dialogs | 2026-12-02 | `services/bundleSpecLock.ts` (`lockBundleSpecs`, `extendBundleSpecLocks`), `services/cpqBundleService.ts` (`withBundleSpecLock`, `softDeleteOffering`, `addComponent`, `deleteSlot`, `liveActiveComponents`), `api/product-offerings/route.ts`, `api/bundle-slots/route.ts`; `params` on `CpqCatalogRuleError`, `lib/catalogErrorText.ts`, `components/useCpqRowActions.tsx`; `backend/cpq/specifications/[id]/page.tsx` (slot Active toggle). Tests: `services/__tests__/bundleSpecLock.test.ts`, `lib/__tests__/catalogErrorText.test.ts`, `services/__tests__/cpqBundleService.test.ts`, `services/__tests__/catalogRules.test.ts`, `api/__tests__/catalogRuleRoutes.test.ts` |
| 3. Inventory decomposition by `is_assetizable` | Implemented, tests missing: order activation path | 41c8b6d; ARC path ebab2ec (XD-273) | 2026-05-09 | Split in `services/cpqOrderService.ts` (order activation) and `services/cpqInventoryService.ts` (ARC add lines). Only the ARC path has a test (`services/__tests__/cpqInventoryService.arc.test.ts`); no unit test asserts asset creation on order activation |

## As-built notes

- **No `slot_id` on quote lines**: the child-to-slot mapping uses the bundle's active `CpqOfferingComponent` row (V-COMP-5 makes the child offering unique per bundle). Decided in the [2026-11-17 bundle spec](../../.ai/specs/2026-11-17-cpq-bundle-setup-and-quote-completeness.md) to avoid a second source of truth.
- **Add-to-Quote flow** (2026-11-17, #131): expansion is opt-in through `expandBundleDefaults` on `POST /api/cpq/quotes/:quoteId/items` (default `false`), not automatic. There are no `addBundleToQuote`, `swapComponent`, `addOptionalComponent` or `removeComponent` quoting methods: expansion runs inside `addQuoteItem`, a swap is remove plus add with `parentLineId`, and `removeQuoteItem` removes the line subtree (V-QBUN-5).
- **Quote-time rules**: V-QBUN-1..4 run in `validateBundleSlots` (`packages/cpq/src/modules/cpq/services/cpqValidationService.ts`) on every recalculation. Errors carry `type: 'bundle_slot'`; ARC-mirrored bundles are grandfathered; `parent_child` add-ons are exempt from V-QBUN-3. V-QBUN-3 carries `code: 'V-QBUN-3'` and `params: { bundleName }` (2026-12-02); when the child line's offering was deleted (which deletes the components pointing at it) it says so and names it: `V-QBUN-3: Offering "<name>" was deleted from the catalog and is no longer a component of bundle <bundle>` with `params.offeringName` and `offeringDeleted: true` (one lookup of deleted offerings per validation). The backoffice translates both (`lib/quoteErrorText.ts`, `cpq.quotes.errors.vQbun3*`). Quote to order conversion returns 422 `BUNDLE_INCOMPLETE` while stored slot errors exist.
- **Route shape**: CPQ `route.ts` style with `?id=` on `GET` and `id` in the request for `PUT` / `DELETE`, not `/:id` segments. `GET /api/cpq/bundle-slots` takes `id` or the required `specId`; the `componentGroup` filter is not implemented. An extra `GET /api/cpq/bundle-tree?offeringId=` returns the resolved tree and completeness (`cpq.offerings.view`).
- **Component-only offerings** (#133, feea38b): `CpqProductOffering.isSellable = false` lets an offering be quoted only as a bundle component; conversion refuses a top-level line for it (`V-QLINE-1`).
- **V-SPEC-5** (2026-12-01, fix/cpq-catalog-validation): `PUT /api/cpq/product-specifications` refuses a `specType` change with 400 `V-SPEC-5` while the specification has live (not soft-deleted) offerings or bundle slots it owns, active or not (`DefaultCpqCatalogRulesService.assertSpecTypeChangeAllowed`). Sending the stored type again is not a change. Together with V-SLOT-1 this also keeps V-SPEC-6: a bundle spec with slots cannot become `simple`.
- **V-OFF-8** (2026-12-01, fix/cpq-catalog-validation): `DefaultCpqBundleService.assertBundleCanBeActive` answers 400 `V-OFF-8` naming the missing groups. A group is required when its `cardinalityMin >= 1`; it is satisfied by one live, active component in any slot of the group (same test as `validateBundleCompleteness`, which now shares `requiredSlotGroupsWithoutComponents`). Cardinality is per component group and V-SLOT-3 keeps it identical across the group's slots, so the group minimum is read from its first active slot, exactly as before and as the quote-time V-QBUN-1 check does. Checked when a bundle offering becomes `active`: on `POST` with `lifecycleStatus: 'active'` (a new offering has no components, so this only passes when the spec has no required group) and on `PUT` when the stored status was not `active` or the spec / type changes. Create the bundle as `draft`, add components, then set it `active`. An already active bundle stays editable. No AI tool changes an offering's lifecycle: the catalog assistant creates such a bundle as `draft`, adds the components and sends the operator to `/backend/cpq/offerings/<id>` to activate it (`manuals/cpq-ai-agent.md`).
- **Seed data and V-SLOT-3**: the Puffin bundle seeds (`src/modules/demo_puffin/seeds/seeders/bundles.ts`) give slots of one component group different cardinalities (ecommerce `database` 1..1 + `cache` 0..1; business `compute` 1..1 + 0..2 and `workspace` 1..1 + 0..1). Seeds write with the EntityManager, so V-SLOT-3 never runs on them. For such groups V-OFF-8, `validateBundleCompleteness` and V-QBUN-1 all read the minimum from the group's first slot in canonical order (`sortOrder`, `createdAt`, `id`; see "Deterministic group minimum"): the business office bundle's `compute` and `workspace` groups are required (their `sortOrder` 0 / 5 slots have min 1). Every seeded bundle has a component in every group whose slots require one. The seed data is not changed.
- **Decided 2026-12-01 by Kamil (delegated), V-OFF-8 also guards an active bundle**: a write that would leave a required slot group of an `active` bundle offering without a component is refused with 400 `{ error: 'V-OFF-8: ...', code: 'V-OFF-8' }` (same shape and code as the activation check). The offering is not moved back to `draft`. Draft bundles are not affected.
  - **Component removal** (`DELETE /api/cpq/offering-components`, `DefaultCpqBundleService.removeComponent`): refused when the component is the last live, active one of a required group; the message names the group: `V-OFF-8: The active bundle offering <name> needs a component in every required slot group; removing this component would leave "<group>" without one. Add another component to the group first, or set the offering to draft`.
  - **Required slot** (`POST` / `PUT /api/cpq/bundle-slots`, `createSlot` / `updateSlot`): refused when the change makes a group required that an active bundle offering of the specification has no component for; the message lists the offerings by name and `details` carries one `{ rule: 'V-OFF-8', message: '<name>: no component for "<group>"' }` per offering: `V-OFF-8: Required slot group "<group>" would have no component on these active bundle offerings: <names>. Add the components to those offerings first, set them to draft, or create the slot as optional (cardinalityMin 0) and make it required once the components are in place`. A new slot in a group the offerings already fill passes.
  - **As built, beyond the literal decision**: switching a component off (`PUT /api/cpq/offering-components` with `isActive: false`) counts as removing it, and on `PUT /api/cpq/bundle-slots` "making a slot required" covers raising `cardinalityMin` from 0, switching a required slot back on (`isActive: true`), moving it to another `componentGroup`, and a `sortOrder` change that makes it the group's first slot. A component or slot that is switched off fills or requires nothing (the activation check and V-QBUN-1 ignore it), so without this the rule could be bypassed in one step.
  - **Switching a slot off** (`PUT /api/cpq/bundle-slots { isActive: false }`): the after-state drops the slot's own requirement AND the components in it. It is refused only when a required group that still has an active required slot is left without a component on an active bundle offering; otherwise (an optional group, or the group's only required slot) it is allowed. Message: `V-OFF-8: Switching off slot <name> would leave required slot group "<group>" without a component on these active bundle offerings: <names>. Add a component in another active slot of the group first, or set those offerings to draft`, with `details` per offering.
  - **Deleting a slot** (`DELETE /api/cpq/bundle-slots`, `deleteSlot`; 2026-12-02, fix/cpq-catalog-i18n-locks-dialogs): a slot with active components is refused first (see the next bullet). Otherwise the deletion goes through the same V-OFF-8 check as a switch-off, because a group's minimum comes from its first slot: deleting an optional first slot of a group whose next slot requires a component makes the group required. Refused with 400 `V-OFF-8: Deleting slot <name> would leave required slot group "<group>" without a component on these active bundle offerings: <names>. Add the components to those offerings first, or set them to draft`, `params.reason: 'slot_delete'`, `details` per offering. Before, `deleteSlot` ran no V-OFF-8 check.
  - **A slot that still holds components** (2026-12-02, fix/cpq-catalog-i18n-locks-dialogs; found by the UI test): the spec's API rule ("cannot delete if active offering components reference this slot") has no rule id; it answered a plain English 400 `Cannot delete slot with active offering components` that the backoffice could not translate. It is now a catalog rule error with its own code (no `V-SLOT-*` id exists for it, so it follows `SPEC_NOT_FOUND` / `CHILD_OFFERING_NOT_FOUND`): 400 `SLOT_HAS_COMPONENTS: Cannot delete slot <name>: it still holds <n> active offering component(s) (<child names>) in bundle offering(s) <bundle names>. Remove those components first, or switch the slot off instead`, `params: { slotName, componentCount, childOfferingCount, offeringCount, components, offerings }`, names sorted and capped at 10 per kind (`CATALOG_RULE_NAME_LIMIT`). Only live, active components whose bundle offering and child offering are both live count; before, a component of a deleted bundle offering blocked the slot forever. Translated in the backoffice (`cpq.catalogErrors.slotHasComponents`, en / pl / de / es). `DefaultCpqBundleService.assertSlotHasNoComponents`; tests in `cpqBundleService.test.ts`, `catalogRuleRoutes.test.ts`, `catalogErrorText.test.ts`.
  - The check compares the required groups missing before and after the write (`newlyMissingRequiredSlotGroups`, `lib/bundleSlotGroups.ts`) with the same first-slot group minimum as the activation check and V-QBUN-1. A group already missing on stored data (seeds write around the rules) does not block an unrelated edit.
- **Decided 2026-12-01 by Kamil (delegated), deleting a component offering**: `DELETE /api/cpq/product-offerings` refuses an offering that is the last live, active component of a required slot group of an `active` bundle offering (`DefaultCpqBundleService.assertOfferingRemovalKeepsBundlesComplete`). 400 `{ error, code: 'V-OFF-8', details }`, message `V-OFF-8: Offering <name> is the last component of a required slot group of an active bundle offering: "<group>" of <bundle>. Add another component to the group first, or set the bundle offering to draft, then delete it`, one `details` entry per bundle. Draft bundles are not checked. Deprecating or switching off the child offering is not guarded (the component stays and still counts for V-OFF-8).
  - **A component behind a deleted child covers nothing** (2026-12-02, fix/cpq-catalog-i18n-locks-dialogs; found by the API test of this branch): every V-OFF-8 count (`liveActiveComponents`: activation, component removal, slot changes, offering delete) ignores a component whose child offering is soft-deleted. Before, deleting the two children of a required group one after another passed twice (sequentially and in parallel), because the second check still counted the component behind the first, already deleted child; an activation could also count such a component. Since round 3 of the review, deleting an offering (`softDeleteOffering`) also soft-deletes, with the same `deletedAt`, the components that point at it as their child (components of the offering itself, when it is a bundle, stay); before, they stayed live and showed as "Unknown" rows on the bundle page. Components orphaned by earlier offering deletes are cleaned up by the data migration `Migration20261202120000_cpq_orphaned_rows_cleanup` (approved by Kamil on 2026-12-02 as a separate change) (decided separately on 2026-12-02, fix/cpq-orphaned-rows-cleanup): it soft-deletes, per tenant and with the child offering's `deletedAt`, the live components whose child offering is deleted (idempotent, irreversible, `down()` is a no-op). Every V-OFF-8 count still ignores such components, because data written by another path may not be clean. A draft quote line for the deleted child then gets V-QBUN-3 naming the deleted offering (see "Quote-time rules").
  - **Adding a component** (`POST /api/cpq/offering-components`, `addComponent`): the child offering must exist and be live; a missing or deleted child answers 400 `CHILD_OFFERING_NOT_FOUND` (catalog rule shape; was 404 `Child offering not found`).
- **Deterministic group minimum** (2026-12-01, fix/cpq-catalog-decisions): a group's minimum is read from its first slot in canonical order: `sortOrder`, then `createdAt`, then `id` (`compareSlotOrder` / `SLOT_ORDER_BY` in `lib/bundleSlotGroups.ts`). `missingRequiredSlotGroups` sorts its input, and the slot reads behind V-OFF-8 (`activeSlots`, the offering delete check), V-QBUN-1 (`cpqValidationService.validateBundleSlots`, which also sorts) and the bundle tree use that `orderBy`. Before, these queries were unordered, so for a group with mixed minimums the answer depended on row order. Tests cover a mixed group in both insertion orders (`cpqBundleService.test.ts`, `validateBundleSlots.test.ts`).
- **V-OFF-8 is serialized per bundle specification** (2026-12-02, fix/cpq-catalog-i18n-locks-dialogs). **Decision record**: on `main` this spec listed concurrent removals (TOCTOU) as a "known limit, out of scope by decision". Kamil delegated the product decisions of this branch on 2026-12-01 ("te decyzje produktowe też ogarnij"); the decision taken is to close the race with a per-specification advisory lock, and it is closed. Every write that can break V-OFF-8 or that V-OFF-8 relies on runs its check and its write in one database transaction that first takes a Postgres transaction-scoped advisory lock keyed by the bundle specification (`pg_advisory_xact_lock(hashtextextended('cpq-bundle-spec:<tenantId>:<specId>', 0))`, `services/bundleSpecLock.ts`):
  - component add (`addComponent`), delete and switch-off (`removeComponent`, `updateComponent` with `isActive: false`); other component updates (sort order, default, switching on) take no lock, they cannot leave a group uncovered;
  - slot create, update (including switch-off) and delete (`createSlot`, `updateSlot`, `deleteSlot`);
  - offering delete (`softDeleteOffering`): locks every bundle specification that uses the offering as a component, active or switched off;
  - bundle activation (`POST` / `PUT /api/cpq/product-offerings` through `withBundleSpecLock`).
  The lock is taken before the check reads slots or components and released on commit or rollback, so a second write on the same specification waits and then checks the committed result (READ COMMITTED). Before, two concurrent removals of the last two components of one group could both pass.
  - **Why the specification, not the offering rows**: a slot change affects every bundle offering of the specification, including one being created `active` or activated at the same moment, which has no row to lock yet. One key per specification covers all those pairs; catalog writes are rare, so the coarser lock costs nothing in practice.
  - **Lock order (no deadlock)**: a transaction only waits for a key that sorts after every key it holds. A known set is locked in sorted order (`lockBundleSpecs`). Where the set is read before the lock (the bundle offering of a component, the parent bundles of a deleted offering), it is read again after locking until it stops growing; a new key that sorts after the held ones is waited for, one that sorts before them is only tried (`pg_try_advisory_xact_lock`, `extendBundleSpecLocks`), and when that one is busy the transaction rolls back and runs again from the start with the full set (at most 3 attempts, then 409 `CATALOG_BUSY`, nothing written; practically unreachable). Before, a component removal whose bundle offering had moved to another specification locked the second specification out of order, which could deadlock against an offering `PUT` that locks both in order.
  - **Offering delete next to a component add**: `softDeleteOffering` first locks the offering's own row (`FOR UPDATE`), `addComponent` first takes a share lock on the child offering's row, so the two wait for each other: an add after the delete sees the child deleted (400 `CHILD_OFFERING_NOT_FOUND`), a delete after the add sees the new parent bundle and locks its specification. Bundle activation (`PUT /product-offerings`) also locks the bundle's own row (`FOR UPDATE`, `withBundleSpecLock(..., { lockOfferingId })`) before the specification locks. Row lock first, then specification locks, in every write. Deleting an offering also soft-deletes the components that point at it (as child), in the same transaction: a component behind a deleted child covers no slot and cannot be quoted, and before this the rows stayed live (found by the API concurrency test). This closes the three-way race add component / activate bundle / delete the child offering.
  - **Ops note**: a waiting writer holds a pooled connection while it waits; there is no `lock_timeout`. Catalog write volume makes this acceptable.
  - Tests: `services/__tests__/bundleSpecLock.test.ts` (each write takes the lock before the check reads; two concurrent removals of a group's last two components, and two concurrent deletes of their child offerings: with the lock one is refused with V-OFF-8, without it both pass; a parent specification that appears while a delete waits is locked in order; a specification that sorts earlier is only tried, and a busy one restarts the transaction; `CATALOG_BUSY` after 3 attempts), `services/__tests__/cpqBundleService.test.ts` and `api/__tests__/catalogRuleRoutes.test.ts` (sequential delete of the two children of a required group: the second is refused; activation with a component behind a deleted child is refused; slot delete V-OFF-8).
- **Structured error params** (2026-12-02, fix/cpq-catalog-i18n-locks-dialogs): every V-OFF-8 refusal also carries `params` next to the unchanged English `error` (additive): `reason` (`activation`, `component_removal`, `slot_required`, `slot_switch_off`, `slot_delete`, `offering_removal`), `groups`, and per reason `offeringName`, `offerings`, `slotName` or `bundles: [{ name, groups }]`; each `details` entry has `params: { offeringName, groups }`. V-SPEC-5 carries `offeringCount`, `slotCount`, `targetingSlotCount` and the names (at most 10 per kind, by name) of the offerings, own slots and bundle specifications whose slots target it; its English message names them too. The backoffice translates these with `lib/catalogErrorText.ts` (en / pl / de / es) and falls back to the server text for anything it does not know.
- **Backoffice** (2026-12-02): the bundle slot edit form has an Active toggle (`PUT /api/cpq/bundle-slots { isActive }`; a new slot starts active); a switched-off slot shows an "Inactive" tag in the slot list. Every delete or remove on the specification and offering pages asks through the framework confirm dialog (`useConfirmDialog`: Escape cancels, Cmd/Ctrl+Enter confirms, destructive style) instead of `window.confirm`, and a refused delete now shows its (translated) error instead of failing silently. The offering and specification list pages (row and bulk delete, `components/useCpqRowActions.tsx`) show the translated reason of a refusal with a known catalog code too (for example V-OFF-8 on an offering delete), and keep their generic message otherwise.
- **Decided 2026-12-01 by Kamil (delegated), V-SPEC-5 also counts slot targets**: `specType` cannot change while a live bundle slot of another bundle targets this specification (`targetSpecId`), active or not, besides its own offerings and slots. `PUT /api/cpq/product-specifications` answers 400 `V-SPEC-5: specType cannot be changed: the specification has <n> offering(s) (<names>) and <n> bundle slot(s) (<names>), and <n> slot(s) of other bundles target it (<bundle names>)` (names added 2026-12-02, at most 10 per kind; a kind with no rows has no list). This keeps the V-SLOT-7 cycle check (run when a slot is created) from being bypassed by turning a slot target into a bundle.
