"use client"
/**
 * Public entry `@dainamite/cpq/wizard` (Walix limitation L2): the wizard
 * runtime an app uses to run a CPQ quoting wizard on its own page and to add
 * its own step types, without importing module-internal paths.
 *
 * - `WizardRunner`: runs a wizard definition (the component behind
 *   `/backend/cpq/wizards/<code>`).
 * - Built-in step types: `registerBuiltInStepTypes()` registers them in the
 *   process-local registry the runner falls back to (call it once on a page
 *   that renders `WizardRunner`); `BUILT_IN_WIZARD_STEP_TYPES` lists their
 *   `type` ids; the step components are exported to wrap or reuse.
 * - App step types: `defineWizardStepType(...)` in the app module's
 *   `widgets/components.ts` (UMES handle `section:cpq.wizard.step.<type>`,
 *   `wizardStepComponentId`). A type is letters, digits, `_` and `-`
 *   (`isValidWizardStepType`), the same rule as the definition validator.
 * - Types: `WizardStepProps` (what a step component gets), the definition
 *   types and `WizardRunnerProps`.
 *
 * Client only (React components). Everything exported here is a public
 * contract: removing or renaming an export, or changing a signature
 * incompatibly, needs a major version.
 */
export { WizardRunner, type WizardRunnerProps } from '../workflows/WizardRunner'
export {
  registerBuiltInStepTypes,
  BUILT_IN_WIZARD_STEP_TYPES,
  type BuiltInWizardStepType,
} from '../workflows/steps/index'
export { CustomerSelectStep } from '../workflows/steps/CustomerSelectStep'
export { OfferingSelectStep } from '../workflows/steps/OfferingSelectStep'
export { ProductConfigureStep } from '../workflows/steps/ProductConfigureStep'
export { ItemListStep } from '../workflows/steps/ItemListStep'
export { ReviewStep } from '../workflows/steps/ReviewStep'
export { InventorySelectStep } from '../workflows/steps/InventorySelectStep'
export { registerStepType, getStepType, listStepTypes } from '../workflows/registry'
export {
  defineWizardStepType,
  wizardStepComponentId,
  wizardStepPropsSchema,
  type WizardStepTypeContribution,
} from '../workflows/stepTypeOverrides'
export { WIZARD_STEP_TYPE_PATTERN, isValidWizardStepType } from '../lib/wizardStepType'
export type {
  WizardStepProps,
  WizardStepType,
  WizardDefinitionResult,
  WizardStepDefinition,
  WizardTransition,
  TransitionCondition,
  WizardStepValidation,
  WizardApplicability,
} from '../workflows/types'
