import { afterEach, describe, expect, it } from 'vitest'

import {
  MISSING_INSTRUMENT_MESSAGE,
  assertServerInstrumented,
  isServerInstrumented,
  markServerInstrumented,
} from '../../src/runtime/utils/instrumented'

const MARKER = Symbol.for('@mttzzz/nuxt-sentry:server-instrumented')

describe('метка серверного init', () => {
  afterEach(() => {
    Reflect.deleteProperty(globalThis, MARKER)
  })

  it('до init метки нет, после markServerInstrumented — есть, и она общая на процесс (globalThis, Symbol.for)', () => {
    expect(isServerInstrumented()).toBe(false)
    markServerInstrumented()
    expect(isServerInstrumented()).toBe(true)
    expect(Reflect.get(globalThis, MARKER)).toBe(true)
  })
})

describe('assertServerInstrumented', () => {
  it('сборка обещала init, а он не выполнился → бросает с понятным текстом про index.mjs и polyfills', () => {
    expect(() => {
      assertServerInstrumented({ injected: true, prerender: false, initialized: false })
    }).toThrow(MISSING_INSTRUMENT_MESSAGE)
    expect(MISSING_INSTRUMENT_MESSAGE).toContain('instrument.server.mjs')
    expect(MISSING_INSTRUMENT_MESSAGE).toContain('#nitro/virtual/polyfills')
  })

  it('init выполнился (метка модуля или Sentry поднят своим preload) → тишина', () => {
    expect(() => {
      assertServerInstrumented({ injected: true, prerender: false, initialized: true })
    }).not.toThrow()
  })

  it('сборка init не обещала (dev, не production) → тишина', () => {
    expect(() => {
      assertServerInstrumented({ injected: false, prerender: false, initialized: false })
    }).not.toThrow()
  })

  it('prerender-воркер Nitro собирается отдельно и init не получает → тишина', () => {
    expect(() => {
      assertServerInstrumented({ injected: true, prerender: true, initialized: false })
    }).not.toThrow()
  })
})
