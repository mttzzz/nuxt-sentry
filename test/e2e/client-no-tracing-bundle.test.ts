import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { setup, useTestContext } from '@nuxt/test-utils/e2e'
import * as Sentry from '@sentry/vue'
import { beforeAll, describe, expect, it } from 'vitest'

/*
 * Настоящая production-сборка SPA без Session Replay (как у kp.modmb.com) с клиентским плагином модуля: в клиентских
 * чанках не должно быть трассировки браузера — ни `browserTracingIntegration`, ни web-vitals, ни performance-кода
 * `@sentry/browser-utils`, который только она и тянет. Replay отключён намеренно: `@sentry/replay` сам использует
 * performance-код browser-utils, и при `replay: true` он лежит в отдельном ленивом чанке replay (entry при этом чист).
 *
 * Имена ниже сверены с клиентской сборкой модуля 1.1.0 (с `browserTracingIntegration` в init): все они там есть, а в
 * сборке 2.0 — ни одного. Фикстура собирается без минификации (nuxt.config.ts): имена функций остаются в чанках, а на
 * tree-shaking это не влияет — граф модулей обрезается до минификации. Ищем идентификаторы кода, а не слова вообще:
 * `browserTracingIntegration` упоминается в комментариях @sentry/core, и это не код.
 *
 * Без вызова клиентского плагина сборщик не положил бы Sentry в клиент вовсе, и проверять было бы нечего: тест
 * убеждается, что код init модуля (`captureConsoleIntegration`, `browserSessionIntegration`) в сборке есть.
 */

await setup({
  rootDir: fileURLToPath(new URL('../fixtures/no-tracing', import.meta.url)),
  /* Сервер не нужен: проверяется только собранный клиент. Сборка при этом остаётся включённой. */
  server: false,
})

const TRACING_MARKERS = [
  'function browserTracingIntegration',
  '_browserTracingIntegration',
  'startTrackingWebVitals',
  'startTrackingLongTasks',
  'instrumentPerformanceObserver',
  'addPerformanceInstrumentationHandler',
  'addPerformanceEntries',
  'addLcpInstrumentationHandler',
  'addClsInstrumentationHandler',
  'PerformanceObserver',
  'instrumentFetchRequests',
  'shouldAttachHeaders',
] as const

/* Экспорты виртуального модуля `#nuxt-sentry/config`, которых с 2.0 нет: опции трассировки и то, что работало только на неё. */
const REMOVED_CONFIG_EXPORTS = [
  'tracesSampleRate',
  'queueTracesSampleRate',
  'tracePropagationTargets',
  'ignoredRoutes',
  'cachePrefix',
] as const

interface Bundle {
  file: string
  code: string
}

let bundles: Bundle[] = []
let buildConfig = ''

beforeAll(async () => {
  const { nuxt } = useTestContext()
  const assets = join(nuxt!.options.buildDir, 'output', 'public', '_nuxt')
  const entries = await readdir(assets, { recursive: true })
  const files = entries.filter((file) => file.endsWith('.js'))
  bundles = await Promise.all(files.map(async (file) => ({ file, code: await readFile(join(assets, file), 'utf8') })))
  buildConfig = await readFile(join(nuxt!.options.buildDir, 'nuxt-sentry-build-config.mjs'), 'utf8')
})

describe('клиентская сборка без replay: трассировки браузера нет', () => {
  it('контроль: клиентские чанки собраны, а init модуля (console, сессии браузера) в них есть', () => {
    expect(bundles.length, 'в public/_nuxt нет ни одного .js').toBeGreaterThan(0)
    for (const marker of ['captureConsoleIntegration', 'browserSessionIntegration']) {
      expect(
        bundles.some(({ code }) => code.includes(marker)),
        `ни в одном клиентском чанке нет ${marker}: клиентский плагин модуля не попал в сборку, и проверка ниже ничего не ловит`,
      ).toBe(true)
    }
  })

  it('контроль: @sentry/vue по-прежнему экспортирует browserTracingIntegration (иначе проверка ниже ничего не ловит)', () => {
    expect(Object.keys(Sentry)).toContain('browserTracingIntegration')
  })

  it.each(TRACING_MARKERS)('в клиентских чанках нет «%s»', (marker) => {
    const found = bundles.filter(({ code }) => code.includes(marker)).map(({ file }) => file)

    expect(found, `${marker} попал в клиентскую сборку: где-то подключена трассировка браузера`).toEqual([])
  })
})

describe('виртуальный модуль #nuxt-sentry/config', () => {
  it.each(REMOVED_CONFIG_EXPORTS)('не экспортирует «%s»', (name) => {
    expect(buildConfig).not.toMatch(new RegExp(`export const ${name}\\b`, 'u'))
  })

  it('контроль: остальные экспорты на месте', () => {
    for (const name of ['dsn', 'tunnelIngestUrl', 'additionalIgnorePatterns', 'disabledRoutes', 'release']) {
      expect(buildConfig, name).toMatch(new RegExp(`export const ${name}\\b`, 'u'))
    }
  })
})
