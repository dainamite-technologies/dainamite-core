"use client"
/**
 * Public entry `@dainamite/cpq/fulfillment/editor` (spec 2026-12-11 Walix
 * upstream seams, item 3): the device-details editor the order activation
 * dialog and the asset page use. Client only. Feed it
 * `activeFulfillmentAttributes(...)` from `@dainamite/cpq/fulfillment`.
 *
 * Props: `attributes`, `values`, `onChange(next)`, optional `disabled` and
 * `testIdPrefix` (default `cpq-fulfillment`). Public contract like
 * `@dainamite/cpq/fulfillment`.
 */
export { FulfillmentValuesEditor, type FulfillmentValuesEditorProps } from '../components/FulfillmentValuesEditor'
export type { FulfillmentAttributeView } from '../lib/fulfillmentAttributes'
