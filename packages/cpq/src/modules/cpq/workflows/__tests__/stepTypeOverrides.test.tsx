import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { registerComponentOverrides, type ComponentOverride } from '@open-mercato/shared/modules/widgets/component-registry'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { WizardRunner } from '../WizardRunner'
import { registerStepType } from '../registry'
import { defineWizardStepType, wizardStepComponentId, wizardStepPropsSchema } from '../stepTypeOverrides'
import type { WizardDefinitionResult, WizardStepProps } from '../types'

const SCOPE = { tenantId: 't-1', organizationId: 'o-1' }

function definitionWith(type: string): WizardDefinitionResult {
  return {
    id: 'w-1',
    code: 'walix-test',
    name: 'Test wizard',
    description: null,
    version: 1,
    steps: [{ stepId: 's1', type, title: 'First step', config: { hint: 'cfg' }, transitions: [] }],
    applicability: null,
    paramsSchema: null,
    surface: 'backend',
    isActive: true,
    metadata: null,
    createdAt: '2026-12-11T00:00:00.000Z',
    updatedAt: '2026-12-11T00:00:00.000Z',
  }
}

const render = (type: string) =>
  renderToStaticMarkup(
    <I18nProvider locale="en" dict={{}}>
      <WizardRunner definition={definitionWith(type)} scope={SCOPE} />
    </I18nProvider>,
  )

function SiteSurveyStep({ stepDefinition, config, scope }: WizardStepProps) {
  return <div data-testid="site-survey">{`${stepDefinition.title}|${String(config.hint)}|${scope.organizationId}`}</div>
}

afterEach(() => registerComponentOverrides([]))

describe('wizardStepComponentId', () => {
  it('is section:cpq.wizard.step.<type>', () => {
    expect(wizardStepComponentId('acme_site_survey')).toBe('section:cpq.wizard.step.acme_site_survey')
  })
})

describe('defineWizardStepType', () => {
  it('fits a module\'s componentOverrides array as is', () => {
    const componentOverrides: ComponentOverride[] = [defineWizardStepType({ type: 'acme_typed', component: SiteSurveyStep })]
    expect(componentOverrides).toHaveLength(1)
  })

  it('builds a replacement override on the step handle', () => {
    const override = defineWizardStepType({ type: 'acme_site_survey', component: SiteSurveyStep, features: ['acme.view'], moduleId: 'acme' })
    expect(override).toMatchObject({
      target: { componentId: 'section:cpq.wizard.step.acme_site_survey' },
      priority: 0,
      features: ['acme.view'],
      metadata: { module: 'acme' },
      replacement: SiteSurveyStep,
    })
  })

  it('refuses a type that cannot be a handle segment', () => {
    expect(() => defineWizardStepType({ type: 'bad type', component: SiteSurveyStep })).toThrow('Invalid wizard step type')
  })

  it('validates the runner props loosely', () => {
    expect(wizardStepPropsSchema.safeParse({ onComplete: () => undefined, stepDefinition: {} }).success).toBe(true)
    expect(wizardStepPropsSchema.safeParse({}).success).toBe(false)
  })
})

describe('WizardRunner step rendering', () => {
  it('renders an app-contributed step type from widgets/components.ts, with the step props', () => {
    registerComponentOverrides([defineWizardStepType({ type: 'acme_site_survey', component: SiteSurveyStep })])
    const html = render('acme_site_survey')
    expect(html).toContain('data-testid="site-survey"')
    expect(html).toContain('First step|cfg|o-1')
    expect(html).not.toContain('Unknown step type')
  })

  it('still renders a step type registered with registerStepType', () => {
    registerStepType({ type: 'acme_legacy', label: 'Legacy', description: 'Legacy step', component: () => <p>legacy step</p> })
    expect(render('acme_legacy')).toContain('legacy step')
  })

  it('lets an override replace a registered step type', () => {
    registerStepType({ type: 'acme_replaced', label: 'Replaced', description: 'Replaced step', component: () => <p>built-in</p> })
    registerComponentOverrides([defineWizardStepType({ type: 'acme_replaced', component: () => <p>from the app</p> })])
    const html = render('acme_replaced')
    expect(html).toContain('from the app')
    expect(html).not.toContain('built-in')
  })

  it('shows the unknown step notice, naming the handle, for a type nobody provides', () => {
    const html = render('acme_missing')
    expect(html).toContain('Unknown step type')
    expect(html).toContain('section:cpq.wizard.step.acme_missing')
  })

  it('does not apply an override gated by a feature the user lacks', () => {
    registerComponentOverrides([defineWizardStepType({ type: 'acme_gated', component: SiteSurveyStep, features: ['acme.secret'] })])
    expect(render('acme_gated')).toContain('Unknown step type')
  })
})
