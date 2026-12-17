import { readFileSync } from 'fs'
import { join } from 'path'
import { catalogErrorText, catalogResponseErrorText, designTimeDetailText, knownCatalogErrorText } from '../catalogErrorText'
import { englishText } from '../viewText'
import { CpqCatalogRuleError } from '../../services/catalogRuleError'

/** Records each call and answers `<key>|<params>`, so tests see the key and params picked. */
function recordingT() {
  const calls: Array<{ key: string; fallback: string; params?: Record<string, string | number> }> = []
  const t = (key: string, fallback: string, params?: Record<string, string | number>) => {
    calls.push({ key, fallback, params })
    return `${key}|${JSON.stringify(params ?? {})}`
  }
  return { t, calls }
}

/** A translator backed by a real CPQ dictionary, with the framework's `{param}` substitution. */
function dictionaryT(locale: string) {
  const dict = JSON.parse(readFileSync(join(__dirname, '..', '..', 'i18n', `${locale}.json`), 'utf8')) as Record<string, string>
  return (key: string, fallback: string, params?: Record<string, string | number>) =>
    englishText(key, dict[key] ?? fallback, params)
}

/** The JSON a route answers for a rule error (`catalogRuleErrorResponse`). */
function body(err: CpqCatalogRuleError) {
  return JSON.parse(JSON.stringify({ error: err.message, code: err.code, params: err.params, details: err.details }))
}

const FALLBACK = 'Failed to save'

describe('catalogErrorText: mapping', () => {
  it.each([
    ['V-REL-1', {}, 'cpq.catalogErrors.vRel1'],
    ['V-REL-2', { sourceSpec: 'A', targetSpec: 'B' }, 'cpq.catalogErrors.vRel2'],
    ['V-REL-3', { sourceSpec: 'A', targetSpec: 'B', relationshipType: 'requires', existingType: 'excludes' }, 'cpq.catalogErrors.vRel3'],
    ['V-REL-4', { cardinalityMin: -1 }, 'cpq.catalogErrors.vRel4'],
    ['V-REL-5', { cardinalityMin: 3, cardinalityMax: 1 }, 'cpq.catalogErrors.vRel5'],
    ['RELATIONSHIP_EXISTS', { sourceSpec: 'A', targetSpec: 'B', relationshipType: 'requires' }, 'cpq.catalogErrors.relationshipExists'],
    ['RELATIONSHIP_EXISTS', {}, 'cpq.catalogErrors.relationshipExistsGeneric'],
    ['SPEC_NOT_FOUND', { side: 'source' }, 'cpq.catalogErrors.specNotFound.source'],
    ['SPEC_NOT_FOUND', { side: 'target' }, 'cpq.catalogErrors.specNotFound.target'],
    ['V-OFF-2', { specCode: 'F', specName: 'Fiber', reason: 'inactive' }, 'cpq.catalogErrors.vOff2.inactive'],
    ['V-OFF-2', { specCode: 'F', specName: 'Fiber', reason: 'deprecated' }, 'cpq.catalogErrors.vOff2.deprecated'],
    ['V-OFF-6', {}, 'cpq.catalogErrors.vOff6'],
    ['V-OFF-7', { offeringType: 'simple', specType: 'bundle' }, 'cpq.catalogErrors.vOff7'],
    ['V-OFF-8', { reason: 'activation', groups: ['cpe'] }, 'cpq.catalogErrors.vOff8.activation'],
    ['V-OFF-8', { reason: 'component_removal', offeringName: 'Home', groups: ['access'] }, 'cpq.catalogErrors.vOff8.componentRemoval'],
    ['V-OFF-8', { reason: 'slot_required', groups: ['cpe'], offerings: ['Home'] }, 'cpq.catalogErrors.vOff8.slotRequired'],
    ['V-OFF-8', { reason: 'slot_switch_off', slotName: 'Access', groups: ['access'], offerings: ['Home'] }, 'cpq.catalogErrors.vOff8.slotSwitchOff'],
    ['V-OFF-8', { reason: 'slot_delete', slotName: 'CPE', groups: ['cpe'], offerings: ['Home'] }, 'cpq.catalogErrors.vOff8.slotDelete'],
    ['V-OFF-8', { reason: 'offering_removal', offeringName: 'Fiber', bundles: [{ name: 'Home', groups: ['access'] }] }, 'cpq.catalogErrors.vOff8.offeringRemoval'],
    ['CHILD_OFFERING_NOT_FOUND', {}, 'cpq.catalogErrors.childOfferingNotFound'],
    ['CATALOG_BUSY', {}, 'cpq.catalogErrors.catalogBusy'],
    ['V-SPEC-5', { offeringCount: 1, slotCount: 0, targetingSlotCount: 0, offerings: ['O'], slots: [], bundles: [] }, 'cpq.catalogErrors.vSpec5.inUse'],
    ['SPEC_IN_USE', { offeringCount: 1, slotCount: 0, targetingSlotCount: 0, inventoryCount: 0, offerings: ['O'], slots: [], bundles: [] }, 'cpq.catalogErrors.specInUse.delete'],
    ['SPEC_IN_USE', { offeringCount: 0, slotCount: 0, targetingSlotCount: 0, inventoryCount: 2, offerings: [], slots: [], bundles: [] }, 'cpq.catalogErrors.specInUse.inventory'],
    ['SLOT_HAS_COMPONENTS', { slotName: 'A', componentCount: 1, childOfferingCount: 1, offeringCount: 1, components: ['C'], offerings: ['B'] }, 'cpq.catalogErrors.slotHasComponents'],
  ])('%s %j -> %s', (code, params, key) => {
    const { t, calls } = recordingT()
    catalogErrorText(t, { error: `${code}: server text`, code, params }, FALLBACK)
    expect(calls.map((c) => c.key)).toContain(key)
  })

  it('V-OFF-7 shows the type names as the editors label them, not the raw values', () => {
    const { t, calls } = recordingT()
    catalogErrorText(t, { error: 'V-OFF-7: x', code: 'V-OFF-7', params: { offeringType: 'bundle', specType: 'simple' } }, FALLBACK)
    expect(calls.map((c) => c.key)).toEqual(['cpq.offerings.type.bundle', 'cpq.specifications.type.simple', 'cpq.catalogErrors.vOff7'])
    expect(calls[2].params).toEqual({ offeringType: 'cpq.offerings.type.bundle|{}', specType: 'cpq.specifications.type.simple|{}' })
  })

  it('knownCatalogErrorText answers only for a code it can translate (list pages keep their own message otherwise)', () => {
    const { t } = recordingT()
    expect(knownCatalogErrorText(t, { error: 'V-OFF-8: x', code: 'V-OFF-8', params: { reason: 'activation', groups: ['cpe'] } })).toBe(
      'cpq.catalogErrors.vOff8.activation|{"groups":"cpq.catalogErrors.quoted|{\\"name\\":\\"cpe\\"}"}',
    )
    expect(knownCatalogErrorText(t, { error: 'Cannot delete: in use' })).toBeNull()
    expect(knownCatalogErrorText(t, { error: 'X-1: x', code: 'X-1' })).toBeNull()
    expect(knownCatalogErrorText(t, null)).toBeNull()
  })

  it('V-OFF-3..5 translate each attribute detail and join them', () => {
    const { t } = recordingT()
    const text = catalogErrorText(
      t,
      {
        error: 'V-OFF-3: Bandwidth is required; vCPU must be a number',
        code: 'V-OFF-3',
        details: [
          { rule: 'V-OFF-3', attribute: 'bw', message: 'Bandwidth is required', params: { check: 'required', attributeName: 'Bandwidth' } },
          { rule: 'V-OFF-4', attribute: 'vcpu', message: 'vCPU must be a number', params: { check: 'number', attributeName: 'vCPU' } },
        ],
      },
      FALLBACK,
    )
    expect(text).toBe('cpq.catalogErrors.vOff3|{"attributeName":"Bandwidth"}; cpq.catalogErrors.vOff4.number|{"attributeName":"vCPU"}')
  })

  it('keeps an attribute detail it does not understand as "<rule>: <server message>"', () => {
    const { t } = recordingT()
    const text = catalogErrorText(
      t,
      {
        code: 'V-OFF-4',
        error: 'V-OFF-4: ...',
        details: [{ rule: 'V-OFF-4', attribute: 'x', message: 'X is odd', params: { check: 'future-check', attributeName: 'X' } }],
      },
      FALLBACK,
    )
    expect(text).toBe('V-OFF-4: X is odd')
  })

  it.each([
    ['min', { min: 1 }, 'cpq.catalogErrors.vOff4.min'],
    ['max', { max: 32 }, 'cpq.catalogErrors.vOff4.max'],
    ['step', { step: 2 }, 'cpq.catalogErrors.vOff4.step'],
    ['boolean', {}, 'cpq.catalogErrors.vOff4.boolean'],
    ['list', {}, 'cpq.catalogErrors.vOff4.list'],
    ['text', {}, 'cpq.catalogErrors.vOff4.text'],
    ['options', { options: ['a', 'b'] }, 'cpq.catalogErrors.vOff4.options'],
    ['dependency', { options: ['a'], parentCode: 'p', parentValue: 'x' }, 'cpq.catalogErrors.vOff5'],
  ])('design-time check %s -> %s', (check, extra, key) => {
    const { t, calls } = recordingT()
    expect(designTimeDetailText(t, { rule: 'V-OFF-4', params: { check, attributeName: 'X', ...extra } })).not.toBeNull()
    expect(calls[0].key).toBe(key)
  })
})

describe('catalogErrorText: fallback to the server text', () => {
  it('uses the server error for an unknown code, a code without the params it needs, or no code', () => {
    const { t } = recordingT()
    expect(catalogErrorText(t, { error: 'V-COMP-2: Child offering spec must match', code: 'V-COMP-2' }, FALLBACK)).toBe('V-COMP-2: Child offering spec must match')
    expect(catalogErrorText(t, { error: 'V-OFF-8: older server text', code: 'V-OFF-8' }, FALLBACK)).toBe('V-OFF-8: older server text')
    expect(catalogErrorText(t, { error: 'V-OFF-8: x', code: 'V-OFF-8', params: { reason: 'slot_required', groups: ['cpe'] } }, FALLBACK)).toBe('V-OFF-8: x')
    expect(catalogErrorText(t, { error: 'V-REL-2: x', code: 'V-REL-2', params: {} }, FALLBACK)).toBe('V-REL-2: x')
    expect(catalogErrorText(t, { error: 'SPEC_IN_USE: x', code: 'SPEC_IN_USE', params: { offeringCount: 1, slotCount: 0, targetingSlotCount: 0 } }, FALLBACK)).toBe('SPEC_IN_USE: x')
    expect(catalogErrorText(t, { error: 'SLOT_HAS_COMPONENTS: x', code: 'SLOT_HAS_COMPONENTS', params: { slotName: 'A' } }, FALLBACK)).toBe('SLOT_HAS_COMPONENTS: x')
    expect(catalogErrorText(t, { error: 'Validation error' }, FALLBACK)).toBe('Validation error')
  })

  it('uses the caller fallback when there is no usable body', () => {
    const { t } = recordingT()
    expect(catalogErrorText(t, null, FALLBACK)).toBe(FALLBACK)
    expect(catalogErrorText(t, { error: '' }, FALLBACK)).toBe(FALLBACK)
  })

  it('catalogResponseErrorText reads the response JSON, and falls back when it is not JSON', async () => {
    const { t } = recordingT()
    const json = new Response(JSON.stringify({ error: 'V-REL-1: x', code: 'V-REL-1' }), { status: 400 })
    expect(await catalogResponseErrorText(t, json, FALLBACK)).toBe('cpq.catalogErrors.vRel1|{}')
    expect(await catalogResponseErrorText(t, new Response('<html>', { status: 500 }), FALLBACK)).toBe(FALLBACK)
  })
})

describe('catalogErrorText with the real dictionaries', () => {
  const pl = dictionaryT('pl')
  const en = dictionaryT('en')

  it('V-OFF-8 component removal reads naturally in Polish, without the rule code in front', () => {
    const err = new CpqCatalogRuleError('V-OFF-8', 'The active bundle offering Fiber Home ...', 400, undefined, {
      reason: 'component_removal',
      offeringName: 'Fiber Home',
      groups: ['access'],
    })
    expect(catalogErrorText(pl, body(err), FALLBACK)).toBe(
      'Aktywny pakiet „Fiber Home” musi mieć komponent w każdej wymaganej grupie slotów; usunięcie tego komponentu zostawi bez komponentu: „access”. Najpierw dodaj do grupy inny komponent albo przestaw pakiet na wersję roboczą',
    )
  })

  it('V-OFF-8 slot switch-off names the slot, the group and the bundles in Polish', () => {
    const err = new CpqCatalogRuleError('V-OFF-8', 'Switching off slot Access ...', 400, undefined, {
      reason: 'slot_switch_off',
      slotName: 'Access',
      groups: ['access'],
      offerings: ['Fiber Home', 'Fiber Pro'],
    })
    const text = catalogErrorText(pl, body(err), FALLBACK)
    expect(text).toMatch(/^Wyłączenie slotu „Access” /)
    expect(text).toContain('„access”')
    expect(text).toContain('Fiber Home, Fiber Pro')
  })

  it('V-OFF-8 offering removal lists each bundle with its groups', () => {
    const err = new CpqCatalogRuleError('V-OFF-8', '...', 400, undefined, {
      reason: 'offering_removal',
      offeringName: 'Fiber 1G',
      bundles: [{ name: 'Fiber Home', groups: ['access'] }, { name: 'Office', groups: ['access', 'backup'] }],
    })
    expect(catalogErrorText(pl, body(err), FALLBACK)).toContain(
      '„access” w pakiecie „Fiber Home”; „access”, „backup” w pakiecie „Office”',
    )
  })

  it('V-SPEC-5 names what blocks the change, with counts and no plural forms', () => {
    const err = new CpqCatalogRuleError('V-SPEC-5', '...', 400, undefined, {
      offeringCount: 12,
      slotCount: 0,
      targetingSlotCount: 1,
      offerings: ['A', 'B'],
      slots: [],
      bundles: ['Business bundle'],
    })
    expect(catalogErrorText(pl, body(err), FALLBACK)).toBe(
      'Nie można zmienić typu specyfikacji, która jest w użyciu: produkty handlowe (12): A, B, +10; sloty innych pakietów (1) w: Business bundle',
    )
  })

  it('V-REL-3 uses the relationship type labels of the editor', () => {
    const err = new CpqCatalogRuleError('V-REL-3', '...', 400, undefined, {
      sourceSpec: 'Port',
      targetSpec: 'Peering',
      relationshipType: 'requires',
      existingType: 'excludes',
    })
    expect(catalogErrorText(pl, body(err), FALLBACK)).toBe(
      'Relacja „Wymaga” między „Port” a „Peering” jest sprzeczna z ich istniejącą relacją „Wyklucza”',
    )
  })

  it('V-OFF-3..5 details in Polish', () => {
    const text = catalogErrorText(
      pl,
      {
        code: 'V-OFF-3',
        error: '...',
        details: [
          { rule: 'V-OFF-3', message: 'x', params: { check: 'required', attributeName: 'Przepustowość' } },
          { rule: 'V-OFF-4', message: 'x', params: { check: 'min', attributeName: 'vCPU', min: 1 } },
        ],
      },
      FALLBACK,
    )
    expect(text).toBe('Pole „Przepustowość” jest wymagane; „vCPU” musi wynosić co najmniej 1')
  })

  it('V-OFF-7 in Polish names the types in Polish', () => {
    const err = new CpqCatalogRuleError('V-OFF-7', '...', 400, undefined, { offeringType: 'bundle', specType: 'simple' })
    expect(catalogErrorText(pl, body(err), FALLBACK)).toBe('Typ produktu handlowego „Pakiet” musi być zgodny z typem specyfikacji „Prosta”')
  })

  it('V-OFF-8 slot_delete in Polish', () => {
    const err = new CpqCatalogRuleError('V-OFF-8', '...', 400, undefined, { reason: 'slot_delete', slotName: 'CPE', groups: ['cpe'], offerings: ['Dom', 'Firma'] })
    expect(catalogErrorText(pl, body(err), FALLBACK)).toBe(
      'Usunięcie slotu „CPE” zostawiłoby wymaganą grupę slotów „cpe” bez komponentu w tych aktywnych pakietach: Dom, Firma. Najpierw dodaj komponenty do tych pakietów albo przestaw je na wersję roboczą',
    )
  })

  it('English output shows the sentence without the rule code; the API error keeps it', () => {
    const err = new CpqCatalogRuleError('V-OFF-8', 'A bundle offering ...', 400, undefined, { reason: 'activation', groups: ['cpe', 'access'] })
    expect(catalogErrorText(en, body(err), FALLBACK)).toBe(
      'A bundle offering can be active only when every required slot group has a component; missing: "cpe", "access"',
    )
    expect(body(err).error).toMatch(/^V-OFF-8: /)
  })

  it('no translated catalog error in any dictionary starts with a rule code', () => {
    for (const locale of ['en', 'pl', 'de', 'es']) {
      const dict = JSON.parse(readFileSync(join(__dirname, '..', '..', 'i18n', `${locale}.json`), 'utf8')) as Record<string, string>
      const prefixed = Object.entries(dict)
        .filter(([key, value]) => key.startsWith('cpq.catalogErrors.') && /^(V-[A-Z]+-\d+|[A-Z][A-Z_]+): /.test(value))
        .map(([key]) => `${locale}:${key}`)
      expect(prefixed).toEqual([])
    }
  })

  it('SLOT_HAS_COMPONENTS in Polish names the slot, the components and the bundles', () => {
    const err = new CpqCatalogRuleError('SLOT_HAS_COMPONENTS', '...', 400, undefined, {
      slotName: 'Access',
      componentCount: 3,
      childOfferingCount: 2,
      offeringCount: 12,
      components: ['Fiber 1G', 'Fiber 2G'],
      offerings: ['Dom', 'Firma'],
    })
    expect(catalogErrorText(pl, body(err), FALLBACK)).toBe(
      'Nie można usunąć slotu „Access”: nadal ma aktywne komponenty (3): Fiber 1G, Fiber 2G, w pakietach Dom, Firma, +10. Najpierw usuń te komponenty albo zamiast tego wyłącz slot',
    )
  })

  it('SPEC_IN_USE in Polish lists what uses the specification, inventory included', () => {
    const err = new CpqCatalogRuleError('SPEC_IN_USE', '...', 400, undefined, {
      offeringCount: 1,
      slotCount: 0,
      targetingSlotCount: 2,
      inventoryCount: 4,
      offerings: ['Fiber 1G'],
      slots: [],
      bundles: ['Business bundle'],
    })
    expect(catalogErrorText(pl, body(err), FALLBACK)).toBe(
      'Nie można usunąć specyfikacji, która jest w użyciu: produkty handlowe (1): Fiber 1G; sloty innych pakietów (2) w: Business bundle; aktywne pozycje w inwentarzu klientów (4)',
    )
    const inventoryOnly = new CpqCatalogRuleError('SPEC_IN_USE', '...', 400, undefined, {
      offeringCount: 0, slotCount: 0, targetingSlotCount: 0, inventoryCount: 1, offerings: [], slots: [], bundles: [],
    })
    expect(catalogErrorText(en, body(inventoryOnly), FALLBACK)).toBe(
      'The specification cannot be deleted while it is in use: active inventory items (1)',
    )
  })
})

describe('device detail refusals (spec 2026-12-10 UC-C2)', () => {
  const pl = dictionaryT('pl')
  const en = dictionaryT('en')

  it('names the device and subscription holding a serial, in the operator language', () => {
    const err = new CpqCatalogRuleError('cpq.asset.attribute_value_taken', 'Serial ZTEG1234 is already held by the device AST-1.', 422, undefined, {
      attributeKey: 'serial', attributeName: 'Serial', value: 'ZTEG1234', assetCode: 'AST-1', subscriptionCode: 'SUB-1', subscriptionName: 'Fiber 300',
    })
    expect(catalogErrorText(en, body(err), FALLBACK)).toBe('Serial "ZTEG1234" is already installed: device AST-1 on subscription SUB-1 (Fiber 300).')
    expect(catalogErrorText(pl, body(err), FALLBACK)).toBe('Serial "ZTEG1234" jest już zainstalowany: urządzenie AST-1 w subskrypcji SUB-1 (Fiber 300).')
  })

  it('a concurrent claim (holder unknown) still reads as a sentence', () => {
    const err = new CpqCatalogRuleError('cpq.asset.attribute_value_taken', 'x', 422, undefined, { attributeKey: 'serial', attributeName: 'Serial', value: 'ZTEG1234' })
    expect(knownCatalogErrorText(en, body(err))).toBe('Serial "ZTEG1234" is already installed on another device.')
  })

  it('translates a missing required value and a value check', () => {
    const required = new CpqCatalogRuleError('cpq.asset.fulfillment_value_required', 'x', 422, undefined, { attributeKey: 'serial', attributeName: 'Serial', assetName: 'ONT' })
    expect(knownCatalogErrorText(en, body(required))).toBe('"Serial" is required for the device "ONT".')
    const check = new CpqCatalogRuleError('cpq.asset.fulfillment_value_invalid', 'x', 422, undefined, { reason: 'check', check: 'max', attributeName: 'Port', max: 8 })
    expect(knownCatalogErrorText(en, body(check))).toBe('"Port" must be at most 8')
  })

  it('translates the attribute rules on the specification page', () => {
    const notAssetizable = new CpqCatalogRuleError('cpq.attribute.fulfillment_time_not_assetizable', 'x', 400, undefined, { specName: 'Fiber service', specCode: 'FIBER' })
    expect(catalogErrorText(en, body(notAssetizable), FALLBACK)).toBe('Installation attributes need an assetizable specification; "Fiber service" creates no devices.')
    const flags = new CpqCatalogRuleError('cpq.attribute.flags_not_supported', 'x', 400, undefined, { reason: 'attribute_type', attributeType: 'boolean' })
    expect(catalogErrorText(en, body(flags), FALLBACK)).toBe('Unique and searchable need a text, number, select or reference attribute.')
  })

  it('falls back to the server text for an unknown reason', () => {
    const err = new CpqCatalogRuleError('cpq.asset.fulfillment_value_invalid', 'Something new', 422, undefined, { reason: 'later' })
    expect(knownCatalogErrorText(en, body(err))).toBeNull()
    expect(catalogErrorText(en, body(err), FALLBACK)).toBe('cpq.asset.fulfillment_value_invalid: Something new')
  })
})
