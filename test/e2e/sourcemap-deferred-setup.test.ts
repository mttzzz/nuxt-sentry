import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadNuxt } from '@nuxt/kit'
import type { Nuxt } from '@nuxt/schema'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { makeTmpDir, removeTmpDir } from '../unit/helpers/tmp-dir'

const rootDir = fileURLToPath(new URL('../fixtures/default', import.meta.url))

/*
 * Как модуль подключается к сборке в зависимости от env: настоящий Nuxt (loadNuxt) со сборочным окружением, без самой сборки.
 * Режим отдельной загрузки включается переменной SENTRY_DEFERRED_UPLOAD_FILE только там, где плагин Sentry подключился бы и
 * так (NODE_ENV=production и SENTRY_AUTH_TOKEN); без неё всё как в обычном режиме. Саму сборку и загрузку проверяют
 * sourcemap-build.test.ts (обычный режим) и sourcemap-deferred-build.test.ts (отдельная загрузка).
 */

const DEFERRED_PLUGIN = '@mttzzz/nuxt-sentry:deferred-upload'
const TELEMETRY_VAR = 'SENTRY_CLI_NO_TELEMETRY'
const originalTelemetry = process.env[TELEMETRY_VAR]

let tmpDir: string
let manifestFile: string

async function withNuxt<T>(run: (nuxt: Nuxt) => T | Promise<T>): Promise<T> {
  const nuxt = await loadNuxt({ cwd: rootDir, dev: false, overrides: { sourcemap: { client: true } } })
  try {
    return await run(nuxt)
  } finally {
    await nuxt.close()
  }
}

/* Имена плагинов `vite.plugins` (вложенные массивы — как их кладёт `sentryVitePlugin` — расплющены). */
function pluginNames(nuxt: Nuxt): string[] {
  const plugins = (nuxt.options.vite.plugins ?? []) as unknown[]
  return plugins.flat(Infinity).map((plugin) => (plugin as { name?: string } | null)?.name ?? '')
}

beforeEach(async () => {
  tmpDir = await makeTmpDir('deferred-setup')
  manifestFile = join(tmpDir, 'manifest.json')
  vi.stubEnv('NODE_ENV', 'production')
  vi.stubEnv('SENTRY_RELEASE', '')
  vi.stubEnv('SENTRY_AUTH_TOKEN', 'sntrys_test_token')
  vi.stubEnv('SENTRY_DEFERRED_UPLOAD_FILE', manifestFile)
  delete process.env[TELEMETRY_VAR]
})

afterEach(async () => {
  vi.unstubAllEnvs()
  if (originalTelemetry === undefined) {
    delete process.env[TELEMETRY_VAR]
  } else {
    process.env[TELEMETRY_VAR] = originalTelemetry
  }
  await removeTmpDir(tmpDir)
})

describe('SENTRY_DEFERRED_UPLOAD_FILE + токен: отдельная загрузка', () => {
  it('к плагину Sentry добавляется свой, запускающий загрузчик', async () => {
    await withNuxt((nuxt) => {
      expect(pluginNames(nuxt)).toEqual(['sentry-vite-plugin', 'sentry-vite-upload-staging', DEFERRED_PLUGIN])
    })
  })

  it('клиентские карты visible переводятся в hidden: чанки без sourceMappingURL, карты остаются на диске', async () => {
    await withNuxt((nuxt) => {
      expect(nuxt.options.sourcemap.client).toBe('hidden')
    })
  })

  it('телеметрия CLI выключена и здесь: её значение наследует загрузчик', async () => {
    await withNuxt(() => {
      expect(process.env[TELEMETRY_VAR]).toBe('1')
    })
  })

  it('`.exit` и `.pid` прошлой сборки с тем же путём забываются при старте, манифест и журнал остаются', async () => {
    await mkdir(tmpDir, { recursive: true })
    for (const suffix of ['', '.log', '.pid', '.exit']) {
      await writeFile(`${manifestFile}${suffix}`, '0\n')
    }

    await withNuxt(() => {
      expect(existsSync(`${manifestFile}.exit`)).toBe(false)
      expect(existsSync(`${manifestFile}.pid`)).toBe(false)
      expect(existsSync(manifestFile)).toBe(true)
      expect(existsSync(`${manifestFile}.log`)).toBe(true)
    })
  })
})

describe('без переменной или без токена — как раньше', () => {
  it.each(['', '  '])(
    'токен и пустая SENTRY_DEFERRED_UPLOAD_FILE (%j): обычный режим, карты `visible` не трогаются (их переключает сам плагин)',
    async (empty) => {
      vi.stubEnv('SENTRY_DEFERRED_UPLOAD_FILE', empty)

      await withNuxt((nuxt) => {
        expect(pluginNames(nuxt)).toEqual(['sentry-vite-plugin', 'sentry-vite-upload-staging'])
        expect(nuxt.options.sourcemap.client).toBe(true)
      })
    },
  )

  it('переменная без токена: плагина Sentry нет вовсе, режим тоже не включается, ничего не трогается', async () => {
    vi.stubEnv('SENTRY_AUTH_TOKEN', '')
    await writeFile(`${manifestFile}.exit`, '0\n')

    await withNuxt((nuxt) => {
      expect(pluginNames(nuxt)).toEqual([])
      expect(nuxt.options.sourcemap.client).toBe(true)
      expect(process.env[TELEMETRY_VAR]).toBeUndefined()
      expect(existsSync(`${manifestFile}.exit`)).toBe(true)
    })
  })

  it('не production: ничего не подключается', async () => {
    vi.stubEnv('NODE_ENV', 'development')

    await withNuxt((nuxt) => {
      expect(pluginNames(nuxt)).toEqual([])
      expect(nuxt.options.sourcemap.client).toBe(true)
    })
  })
})
