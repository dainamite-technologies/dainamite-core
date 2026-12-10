---
'@dainamite/cpq': minor
---

Device details at installation (spec `.ai/specs/2026-12-10-cpq-dated-fulfillment-operations.md`, Phase 3, UC-C2).

Product attributes accept `resolutionTime: 'fulfillment_time'` (only on assetizable specifications) and two new flags, `isUnique` and `isSearchable` (only on `fulfillment_time` attributes of type text, number, select, enum or reference). Fulfillment-time attributes are not asked at sale; they are filled for the device when it is installed. Refusals are 400 `cpq.attribute.fulfillment_time_not_assetizable` and `cpq.attribute.flags_not_supported`.

`POST /api/cpq/orders/{orderId}/activate` takes `fulfillmentValues: { [orderLineId]: { [attributeKey]: value } }` for the assets a new sale creates. Values are checked against the attribute (type, options, checks), and a required fulfillment attribute without a value refuses the activation. The capture runs inside the activation transaction: a refusal activates nothing. New 422 codes: `cpq.asset.fulfillment_value_required`, `cpq.asset.fulfillment_value_invalid` and `cpq.asset.attribute_value_taken` (a unique value already held by a live asset; params name that asset and its subscription).

`PUT /api/cpq/inventory/assets` accepts a `configuration` patch limited to fulfillment-time keys (`null` or an empty value clears an optional one), in one transaction with the other asset fields. Every capture writes a subscription change-log entry of the new type `fulfillment`.

Unique and searchable values are indexed in the new table `cpq_asset_attribute_values` (migration `Migration20261210100000_cpq_fulfillment_attributes`, which also adds `is_unique` and `is_searchable` to `cpq_product_attributes`). A unique value is held only by pending, delivered or active assets; a returned, cancelled or deleted asset frees it. `GET /api/cpq/inventory/assets` filters by `attributeKey` and `attributeValue` (case-insensitive exact match), and `search` also matches searchable values; the AI tool `cpq.list_assets` takes the same filters.

UI: the order's Activate dialog asks the device details per device line, the asset page shows a Device details section with an Edit dialog, the specification page offers the "Fulfillment-time (installation)" resolution with the Unique and Searchable options, and the subscription history shows the captures.
