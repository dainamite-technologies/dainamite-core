import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import * as fulfillment from '../fulfillment'
import * as editor from '../fulfillmentEditor'
import { FulfillmentValuesEditor } from '../../components/FulfillmentValuesEditor'

const PACKAGE_ROOT = path.resolve(__dirname, '../../../../..')
const pkg = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')) as {
  exports: Record<string, { types?: string; default?: string } | string>
}

describe('public entry @dainamite/cpq/fulfillment', () => {
  it('is declared in package.json exports, pointing at the entry files', () => {
    for (const [subpath, file] of [
      ['./fulfillment', 'src/modules/cpq/public/fulfillment.ts'],
      ['./fulfillment/editor', 'src/modules/cpq/public/fulfillmentEditor.ts'],
    ] as const) {
      const entry = pkg.exports[subpath]
      expect(entry).toEqual({ types: `./${file}`, default: `./${file.replace(/^src\//, 'dist/').replace(/\.ts$/, '.js')}` })
      expect(existsSync(path.join(PACKAGE_ROOT, file))).toBe(true)
    }
  })

  it('comes before the wildcard subpaths', () => {
    const keys = Object.keys(pkg.exports)
    expect(keys.indexOf('./fulfillment')).toBeLessThan(keys.indexOf('./*'))
    expect(keys.indexOf('./fulfillment/editor')).toBeLessThan(keys.indexOf('./*/*'))
  })

  it('exports the fulfillment helpers and the refusal text helpers', () => {
    expect(Object.keys(fulfillment).sort()).toEqual([
      'ACTIVATION_DATE_OUT_OF_RANGE',
      'ARC_EFFECTIVE_DATE_OUT_OF_RANGE',
      'ATTRIBUTE_FLAGS_NOT_SUPPORTED',
      'ATTRIBUTE_VALUE_TAKEN',
      'FULFILLMENT_TIME',
      'FULFILLMENT_TIME_NOT_ASSETIZABLE',
      'FULFILLMENT_VALUE_INVALID',
      'FULFILLMENT_VALUE_REQUIRED',
      'INDEXABLE_ATTRIBUTE_TYPES',
      'activationDateErrorText',
      'activeFulfillmentAttributes',
      'arcEffectiveDateErrorText',
      'changedFulfillmentValues',
      'filledFulfillmentValues',
      'isBlankValue',
      'missingRequiredFulfillment',
      'normalizeAttributeValue',
    ])
  })

  it('helpers behave as in the activation dialog', () => {
    const attributes = [
      { code: 'serial', name: 'Serial', resolutionTime: 'fulfillment_time', sortOrder: 2, isRequired: true },
      { code: 'mac', name: 'MAC', resolutionTime: 'fulfillment_time', sortOrder: 1 },
      { code: 'speed', name: 'Speed', resolutionTime: 'design_time' },
    ]
    const active = fulfillment.activeFulfillmentAttributes(attributes)
    expect(active.map((a) => a.code)).toEqual(['mac', 'serial'])
    expect(fulfillment.missingRequiredFulfillment(active, { mac: 'aa' })).toEqual(['Serial'])
    expect(fulfillment.filledFulfillmentValues({ mac: 'aa', serial: '' })).toEqual({ mac: 'aa' })
  })

  it('turns a coded activation refusal into operator text', () => {
    const t = (_key: string, fallback: string, params?: Record<string, unknown>) =>
      fallback.replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
    const body = { code: fulfillment.ACTIVATION_DATE_OUT_OF_RANGE, params: { reason: 'after_today', today: '2026-12-11' } }
    expect(fulfillment.activationDateErrorText(t as never, body, (day) => day)).toContain('2026-12-11')
    expect(fulfillment.activationDateErrorText(t as never, { code: 'other' }, (day) => day)).toBeNull()
    const arc = { code: fulfillment.ARC_EFFECTIVE_DATE_OUT_OF_RANGE, params: { reason: 'before_processing_date', processingDate: '2026-12-11' } }
    expect(fulfillment.arcEffectiveDateErrorText(t as never, arc, (day) => day)).toContain('cannot be backdated')
  })
})

describe('public entry @dainamite/cpq/fulfillment/editor', () => {
  it('exports the editor component the activation dialog uses', () => {
    expect(editor.FulfillmentValuesEditor).toBe(FulfillmentValuesEditor)
  })
})
