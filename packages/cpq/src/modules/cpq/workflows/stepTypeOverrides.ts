import type { ComponentType } from 'react'
import { z, type ZodType } from 'zod'
import type { ComponentOverride } from '@open-mercato/shared/modules/widgets/component-registry'
import type { WizardStepProps } from './types'
import { invalidWizardStepTypeMessage, isValidWizardStepType } from '../lib/wizardStepType'

/**
 * App-contributed wizard step types (spec 2026-12-11 Walix upstream seams,
 * item 4).
 *
 * The wizard runner renders each step through the UMES component handle
 * `section:cpq.wizard.step.<type>` (`wizardStepComponentId(type)`). Its
 * fallback is the step type from the process-local registry
 * (`registerStepType`, the built-in types), or the "unknown step type"
 * notice. So an app module contributes a step type the Open Mercato way: a
 * `replacement` override in its `widgets/components.ts`, which the generator
 * discovers and the app loads on every page (`yarn generate` after adding
 * it). The built-in run page `/backend/cpq/wizards/<code>` and every other
 * `WizardRunner` pick it up; no registration call or side effect is needed.
 *
 * ```ts
 * // src/modules/<app_module>/widgets/components.ts
 * import type { ComponentOverride } from '@open-mercato/shared/modules/widgets/component-registry'
 * import { defineWizardStepType } from '@dainamite/cpq/wizard'
 * import { SiteSurveyStep } from '../components/SiteSurveyStep'
 *
 * export const componentOverrides: ComponentOverride[] = [
 *   defineWizardStepType({ type: 'acme_site_survey', component: SiteSurveyStep }),
 * ]
 * export default componentOverrides
 * ```
 *
 * The same handle also lets an app wrap or replace a built-in step type
 * (`customer_select`, `offering_select`, ...). The handle format is a public
 * contract.
 */

const STEP_HANDLE_PREFIX = 'section:cpq.wizard.step.'

/** Component handle of a wizard step type: `section:cpq.wizard.step.<type>`. */
export function wizardStepComponentId(type: string): string {
  return `${STEP_HANDLE_PREFIX}${type}`
}

/** Loose runtime check of the props the runner passes (the replacement contract of `useRegisteredComponent`). */
export const wizardStepPropsSchema = z.custom<WizardStepProps>(
  (value) =>
    typeof value === 'object'
    && value !== null
    && typeof (value as { onComplete?: unknown }).onComplete === 'function'
    && typeof (value as { stepDefinition?: unknown }).stepDefinition === 'object',
)

export type WizardStepTypeContribution = {
  /** The step `type` used in wizard definitions. Letters, digits, `_` and `-`. */
  type: string
  /** The step component; gets `WizardStepProps`. */
  component: ComponentType<WizardStepProps>
  /** Only users with all these features get this component (others get the fallback). */
  features?: string[]
  /** Highest priority wins when several modules replace the same type. Default 0. */
  priority?: number
  /** Module id, shown in the runtime log when the component fails. */
  moduleId?: string
}

/**
 * The `widgets/components.ts` entry that contributes (or replaces) one wizard
 * step type. Typed as a plain `ComponentOverride`, so it goes straight into the
 * module's `componentOverrides: ComponentOverride[]`.
 */
export function defineWizardStepType(input: WizardStepTypeContribution): ComponentOverride {
  // Same rule as the wizard definition validator (`lib/wizardStepType.ts`).
  if (!isValidWizardStepType(input.type)) {
    throw new Error(invalidWizardStepTypeMessage(String(input.type)))
  }
  return {
    target: { componentId: wizardStepComponentId(input.type) },
    priority: input.priority ?? 0,
    ...(input.features && input.features.length > 0 ? { features: input.features } : {}),
    ...(input.moduleId ? { metadata: { module: input.moduleId } } : {}),
    replacement: input.component as ComponentType<unknown>,
    propsSchema: wizardStepPropsSchema as ZodType<unknown>,
  }
}
