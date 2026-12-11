import { invalidWizardStepTypeMessage, isValidWizardStepType, newInvalidStepTypeIndexes } from '../wizardStepType'
import { defineWizardStepType } from '../../workflows/stepTypeOverrides'
import { wizardStepTypeSchema } from '../../data/validators'

const Step = () => null

describe('wizard step type rule (L17)', () => {
  it.each(['customer_select', 'walix_customer', 'site-survey', 'A1'])('accepts %s everywhere', (type) => {
    expect(isValidWizardStepType(type)).toBe(true)
    expect(wizardStepTypeSchema.safeParse(type).success).toBe(true)
    expect(() => defineWizardStepType({ type, component: Step })).not.toThrow()
  })

  it.each(['walix.customer', 'bad type', '', 'a:b'])('refuses %j everywhere with the same message', (type) => {
    expect(isValidWizardStepType(type)).toBe(false)
    expect(wizardStepTypeSchema.safeParse(type).success).toBe(false)
    expect(() => defineWizardStepType({ type, component: Step })).toThrow(invalidWizardStepTypeMessage(type))
  })

  it('refuses non-strings', () => {
    expect(isValidWizardStepType(undefined)).toBe(false)
    expect(isValidWizardStepType(42)).toBe(false)
  })
})

describe('newInvalidStepTypeIndexes', () => {
  it('lists only invalid types the definition does not store yet', () => {
    const stored = [{ type: 'walix.customer' }, { type: 'review' }]
    const steps = [{ type: 'walix.customer' }, { type: 'review' }, { type: 'walix.pricing' }, { type: 'ok_type' }]
    expect(newInvalidStepTypeIndexes(steps, stored)).toEqual([2])
  })

  it('treats a missing type as invalid and a missing stored list as empty', () => {
    expect(newInvalidStepTypeIndexes([{}, { type: 'x.y' }], null)).toEqual([0, 1])
    expect(newInvalidStepTypeIndexes([{ type: 'review' }])).toEqual([])
  })
})
