import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { setup, useTestContext } from '@nuxt/test-utils/e2e'
import * as Sentry from '@sentry/vue'
import { beforeAll, describe, expect, it } from 'vitest'

/*
 * Настоящая production-сборка фикстуры, чей клиентский код вызывает `createLogger` из
 * `@mttzzz/nuxt-sentry/logger/client` — так его подключает потребитель; subpath разрешается в закоммиченный dist, то есть
 * в то, что он реально получит. Проверяется, что в клиентских чанках нет кода, который попадает туда только вместе с
 * пространством имён `@sentry/vue`, переданным значением.
 *
 * Зачем. До 0.18.1 браузерный логгер звал `sendLoggerReport(Sentry, …)` с `import * as Sentry from '@sentry/vue'`. Объект
 * пространства имён обязан содержать все экспорты модуля, поэтому сборщик оставлял в entry весь @sentry/browser: replay
 * (rrweb), feedback, replayCanvas, profiling, flag-интеграции. Замер ai.pushka.biz: 264 КБ raw / 85 КБ gzip лишнего JS в
 * начальной загрузке каждой страницы. Обращение `Sentry.x` по имени tree-shaking не ломает — ломает само значение
 * `Sentry`, поэтому тест ищет не конкретный файл, а код, который в сборке может оказаться только из-за такой утечки, где
 * бы она ни была (client-logger.ts, plugin.client.ts, session-replay.ts…).
 *
 * Без вызова `createLogger` в клиентском коде сборщик выбросил бы логгер целиком, и проверять было бы нечего: фикстура
 * (test/fixtures/client-logger/app/app.vue) его вызывает, а тест убеждается, что код логгера в сборке есть. Фикстура
 * собирается без минификации (nuxt.config.ts): имена экспортов остаются в чанках, а на tree-shaking это не влияет — граф
 * модулей обрезается до минификации.
 */

await setup({
  rootDir: fileURLToPath(new URL('../fixtures/client-logger', import.meta.url)),
  /* Сервер не нужен: проверяется только собранный клиент. Сборка при этом остаётся включённой. */
  server: false,
})

/* Тег, с которым фикстура зовёт createLogger, и функция общей части логгера: оба обязаны оказаться в клиентской сборке. */
const FIXTURE_TAG = 'fixture-client-logger'
const LOGGER_FUNCTION = 'sendLoggerReport'

/*
 * Публичные экспорты @sentry/browser, которых в клиенте приложения нет (feedback и canvas-запись replay модуль не
 * подключает): в чанках они возможны только как часть пространства имён целиком.
 */
const LEAK_MARKERS = ['feedbackIntegration', 'replayCanvasIntegration'] as const

interface Bundle {
  file: string
  code: string
}

let bundles: Bundle[] = []

beforeAll(async () => {
  const { nuxt } = useTestContext()
  const assets = join(nuxt!.options.buildDir, 'output', 'public', '_nuxt')
  const entries = await readdir(assets, { recursive: true })
  const files = entries.filter((file) => file.endsWith('.js'))
  bundles = await Promise.all(files.map(async (file) => ({ file, code: await readFile(join(assets, file), 'utf8') })))
})

describe('клиентская сборка с createLogger из @mttzzz/nuxt-sentry/logger/client', () => {
  it('контроль: клиентские чанки собраны, а код логгера и его вызов из фикстуры в них есть', () => {
    expect(bundles.length, 'в public/_nuxt нет ни одного .js').toBeGreaterThan(0)
    expect(
      bundles.some(({ code }) => code.includes(LOGGER_FUNCTION)),
      `ни в одном клиентском чанке нет ${LOGGER_FUNCTION}: createLogger выброшен из сборки, и проверка ниже ничего не ловит`,
    ).toBe(true)
    expect(
      bundles.some(({ code }) => code.includes(FIXTURE_TAG)),
      `ни в одном клиентском чанке нет ${FIXTURE_TAG}: код фикстуры не попал в сборку`,
    ).toBe(true)
  })

  it.each(LEAK_MARKERS)(
    'контроль: %s по-прежнему экспортируется @sentry/vue (иначе маркер ничего не ловит)',
    (marker) => {
      expect(Object.keys(Sentry)).toContain(marker)
    },
  )

  it.each(LEAK_MARKERS)(
    'в клиентских чанках нет %s: пространство имён @sentry/vue значением не передаётся',
    (marker) => {
      const leaked = bundles
        .filter(({ code }) => code.includes(marker))
        .map(({ file, code }) => `${file} (${String(code.length)} байт)`)

      expect(
        leaked,
        `${marker} попал в сборку: где-то в клиентском коде модуля пространство имён @sentry/vue (import * as Sentry) ` +
          'передаётся значением, и сборщик держит в entry весь @sentry/browser (replay/rrweb, feedback, profiling…)',
      ).toEqual([])
    },
  )
})
