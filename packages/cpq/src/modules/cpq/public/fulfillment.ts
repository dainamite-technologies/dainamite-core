/**
 * Public entry `@dainamite/cpq/fulfillment` (spec 2026-12-11 Walix upstream
 * seams, item 3): the helpers behind the fulfillment-time ("device details")
 * editors and the operator text of the activation and amend-date refusals.
 *
 * Pure (no server and no React imports): safe in server code, client
 * components and tests. The editor component itself is
 * `@dainamite/cpq/fulfillment/editor` (client only).
 *
 * Everything exported here is a public contract: removing or renaming an
 * export, or changing a signature incompatibly, needs a major version.
 */
export {
  FULFILLMENT_TIME,
  INDEXABLE_ATTRIBUTE_TYPES,
  ATTRIBUTE_VALUE_TAKEN,
  FULFILLMENT_VALUE_REQUIRED,
  FULFILLMENT_VALUE_INVALID,
  FULFILLMENT_TIME_NOT_ASSETIZABLE,
  ATTRIBUTE_FLAGS_NOT_SUPPORTED,
  isBlankValue,
  normalizeAttributeValue,
  activeFulfillmentAttributes,
  missingRequiredFulfillment,
  changedFulfillmentValues,
  filledFulfillmentValues,
  type FulfillmentAttributeView,
} from '../lib/fulfillmentAttributes'
export { ACTIVATION_DATE_OUT_OF_RANGE, activationDateErrorText } from '../lib/activationDateText'
export {
  ARC_EFFECTIVE_DATE_OUT_OF_RANGE,
  arcEffectiveDateErrorText,
  type ArcEffectiveDateRefusalReason,
} from '../lib/arcEffectiveDateText'
