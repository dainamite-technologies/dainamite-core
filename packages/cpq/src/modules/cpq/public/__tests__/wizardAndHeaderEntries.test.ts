import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import * as wizard from '../wizard'
import * as headerActions from '../headerActions'
import { WizardRunner } from '../../workflows/WizardRunner'
import { registerBuiltInStepTypes } from '../../workflows/steps/index'
import { getStepType, listStepTypes } from '../../workflows/registry'
import { defineWizardStepType } from '../../workflows/stepTypeOverrides'
import { CPQ_ORDER_HEADER_ACTIONS, hideHeaderActions } from '../../lib/detailHeaderActions'

const PACKAGE_ROOT = path.resolve(__dirname, '../../../../..')
const pkg = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')) as {
  exports: Record<string, { types?: string; default?: string } | string>
}

describe('public entries @dainamite/cpq/wizard and @dainamite/cpq/header-actions (L2)', () => {
  it('are declared in package.json exports, before the wildcards, pointing at the entry files', () => {
    const keys = Object.keys(pkg.exports)
    for (const [subpath, file] of [
      ['./wizard', 'src/modules/cpq/public/wizard.ts'],
      ['./header-actions', 'src/modules/cpq/public/headerActions.ts'],
    ] as const) {
      expect(pkg.exports[subpath]).toEqual({ types: `./${file}`, default: `./${file.replace(/^src\//, 'dist/').replace(/\.ts$/, '.js')}` })
      expect(existsSync(path.join(PACKAGE_ROOT, file))).toBe(true)
      expect(keys.indexOf(subpath)).toBeLessThan(keys.indexOf('./*'))
    }
  })

  it('wizard entry exports the runner, the built-in step types and the step type helpers', () => {
    expect(Object.keys(wizard).sort()).toEqual([
      'BUILT_IN_WIZARD_STEP_TYPES',
      'CustomerSelectStep',
      'InventorySelectStep',
      'ItemListStep',
      'OfferingSelectStep',
      'ProductConfigureStep',
      'ReviewStep',
      'WIZARD_STEP_TYPE_PATTERN',
      'WizardRunner',
      'defineWizardStepType',
      'getStepType',
      'isValidWizardStepType',
      'listStepTypes',
      'registerBuiltInStepTypes',
      'registerStepType',
      'wizardStepComponentId',
      'wizardStepPropsSchema',
    ])
    expect(wizard.WizardRunner).toBe(WizardRunner)
    expect(wizard.registerBuiltInStepTypes).toBe(registerBuiltInStepTypes)
    expect(wizard.defineWizardStepType).toBe(defineWizardStepType)
  })

  it('BUILT_IN_WIZARD_STEP_TYPES lists exactly what registerBuiltInStepTypes registers', () => {
    wizard.registerBuiltInStepTypes()
    for (const type of wizard.BUILT_IN_WIZARD_STEP_TYPES) {
      expect(getStepType(type)).toBeDefined()
    }
    expect(listStepTypes().map((t) => t.type).sort()).toEqual([...wizard.BUILT_IN_WIZARD_STEP_TYPES].sort())
    expect(getStepType('customer_select')?.component).toBe(wizard.CustomerSelectStep)
    expect(getStepType('review')?.component).toBe(wizard.ReviewStep)
  })

  it('header-actions entry exports the record spots, the row handle and the props transforms', () => {
    expect(Object.keys(headerActions).sort()).toEqual([
      'CPQ_ASSET_HEADER_ACTIONS',
      'CPQ_OFFERING_HEADER_ACTIONS',
      'CPQ_ORDER_HEADER_ACTIONS',
      'CPQ_PRICE_RULE_HEADER_ACTIONS',
      'CPQ_PRICING_TABLE_HEADER_ACTIONS',
      'CPQ_QUOTE_HEADER_ACTIONS',
      'CPQ_SPECIFICATION_HEADER_ACTIONS',
      'CPQ_SUBSCRIPTION_DETAIL_CARDS_SPOT',
      'CPQ_SUBSCRIPTION_HEADER_ACTIONS',
      'CPQ_WIZARD_DEFINITION_HEADER_ACTIONS',
      'detailHeaderActionsComponentId',
      'hideHeaderActions',
      'replaceHeaderAction',
    ])
    expect(headerActions.CPQ_ORDER_HEADER_ACTIONS).toBe(CPQ_ORDER_HEADER_ACTIONS)
    expect(headerActions.CPQ_ORDER_HEADER_ACTIONS.componentId).toBe('section:cpq.order.detail.header-actions')
    expect(headerActions.CPQ_ORDER_HEADER_ACTIONS.actionIds.activate).toBe('activate')
    const props = { actions: [{ id: 'activate', priority: 300, node: null }, { id: 'cancel', priority: 200, node: null }] }
    expect(headerActions.hideHeaderActions('activate')(props)).toEqual(hideHeaderActions('activate')(props))
  })

  it('header-actions entry exports the subscription card spot id (spec 2026-12-15, C4)', () => {
    expect(headerActions.CPQ_SUBSCRIPTION_DETAIL_CARDS_SPOT).toBe('cpq.subscription.detail:cards')
  })

  it('header-actions entry has no React runtime import (safe in widgets/components.ts and server code)', () => {
    for (const file of ['src/modules/cpq/lib/detailHeaderActions.ts', 'src/modules/cpq/lib/detailCards.ts']) {
      const source = readFileSync(path.join(PACKAGE_ROOT, file), 'utf8')
      for (const line of source.split('\n').filter((l) => /^import\b/.test(l))) {
        expect(line).toMatch(/^import type\b/)
      }
    }
  })
})
