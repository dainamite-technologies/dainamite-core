/**
 * The one rule for a wizard step `type` (Walix limitation L17): letters,
 * digits, `_` and `-`. `defineWizardStepType` registers only such types (the
 * type is part of the UMES handle `section:cpq.wizard.step.<type>`), so the
 * definition validator refuses the same set: a definition can no longer name
 * a step type no app can contribute.
 *
 * Pure (no server and no React imports).
 */

export const WIZARD_STEP_TYPE_PATTERN = /^[A-Za-z0-9_-]+$/

/** `true` when `type` is a step type `defineWizardStepType` can register. */
export function isValidWizardStepType(type: unknown): type is string {
  return typeof type === 'string' && WIZARD_STEP_TYPE_PATTERN.test(type)
}

/** Operator / developer text of the refusal, naming the type. */
export function invalidWizardStepTypeMessage(type: string): string {
  return (
    `Invalid wizard step type "${type}": use letters, digits, "_" and "-" only ` +
    '(the types defineWizardStepType can register; for example "acme_site_survey" instead of "acme.site_survey")'
  )
}

type StepWithType = { type?: unknown }

/**
 * Indexes of the steps whose type is invalid AND new to the definition.
 *
 * A definition stored before the rule existed (e.g. `walix.customer`) stays
 * readable and editable: an update may keep the invalid types it already
 * stores, so editing its name or another step does not fail. Only a type the
 * update introduces must follow the rule.
 */
export function newInvalidStepTypeIndexes(
  steps: ReadonlyArray<StepWithType>,
  storedSteps: ReadonlyArray<StepWithType> | null | undefined = [],
): number[] {
  const stored = new Set((storedSteps ?? []).map((step) => step?.type).filter((type): type is string => typeof type === 'string'))
  const out: number[] = []
  steps.forEach((step, index) => {
    const type = step?.type
    if (isValidWizardStepType(type)) return
    if (typeof type === 'string' && stored.has(type)) return
    out.push(index)
  })
  return out
}
