import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vitest'

/* Кроме Nitro ничего не мокаем: nitro/task живёт только внутри сборки Nitro. */
vi.mock('nitro/task', () => ({ defineTask: (task: unknown) => task }))

/*
 * Публичные subpath-экспорты пакета глазами потребителя: ai.pushka.biz импортировал `@mttzzz/nuxt-sentry/task` в своём
 * тесте, и пока закоммиченный dist (его ставит потребитель, `prepack` для github-зависимости не запускается) отдаёт
 * `defineSentryTask` и `runSentryTaskBody`, их контракт держит этот файл.
 */

interface ExportEntry {
  types: string
  import: string
}

const ROOT = new URL('../../', import.meta.url)
const pkg = JSON.parse(readFileSync(new URL('package.json', ROOT), 'utf8')) as {
  exports: Record<string, ExportEntry>
  bin: Record<string, string>
}

describe('subpath-экспорты пакета: закоммиченный dist', () => {
  it.each(Object.entries(pkg.exports))('%s: types и import указывают на существующие файлы', (_subpath, entry) => {
    expect(existsSync(new URL(entry.types, ROOT)), entry.types).toBe(true)
    expect(existsSync(new URL(entry.import, ROOT)), entry.import).toBe(true)
  })

  it('./task: defineSentryTask и runSentryTaskBody есть и в типах, и в значении, и работают', async () => {
    const entry = pkg.exports['./task']
    if (!entry) {
      throw new Error('В exports пакета нет ./task')
    }
    const declaration = readFileSync(new URL(entry.types, ROOT), 'utf8')
    expect(declaration).toContain('defineSentryTask')
    expect(declaration).toContain('runSentryTaskBody')

    const published = (await import(/* @vite-ignore */ fileURLToPath(new URL(entry.import, ROOT)))) as {
      defineSentryTask: unknown
      runSentryTaskBody: (args: unknown) => Promise<unknown>
    }
    expect(published.defineSentryTask).toBeTypeOf('function')
    const outcome = await published.runSentryTaskBody({
      meta: { name: 'public-contract' },
      run: () => Promise.resolve({ synced: 1 }),
      logger: { error: vi.fn() },
    })
    expect(outcome).toEqual({ result: 'success', synced: 1 })
  })

  it('трассировки и Crons в публичном API нет: ни ./utils (instrumentPostgresJs), ни ./cron', () => {
    expect(Object.keys(pkg.exports)).toEqual(['.', './logger', './logger/client', './queue', './task'])
  })

  it('./queue: из значений только withSentryConsumer, продюсерской обёртки нет', async () => {
    const entry = pkg.exports['./queue']
    if (!entry) {
      throw new Error('В exports пакета нет ./queue')
    }
    const published = (await import(/* @vite-ignore */ fileURLToPath(new URL(entry.import, ROOT)))) as Record<
      string,
      unknown
    >
    expect(Object.keys(published)).toEqual(['withSentryConsumer'])
  })
})

/*
 * Загрузчик карт для режима отдельной загрузки (SENTRY_DEFERRED_UPLOAD_FILE): шаблон деплоя и ручной перезапуск зовут bin
 * `nuxt-sentry-upload`, а модуль запускает тот же файл из dist по пути, который сам вычисляет. Если пути разошлись,
 * загрузка тихо не стартует, поэтому согласованность проверяется на закоммиченном dist.
 */
describe('bin nuxt-sentry-upload: закоммиченный dist', () => {
  const binPath = pkg.bin['nuxt-sentry-upload']

  it('указывает на существующий файл с shebang и точкой входа без TS', () => {
    expect(binPath).toBeDefined()
    const file = new URL(binPath ?? '', ROOT)
    expect(existsSync(file)).toBe(true)
    expect(readFileSync(file, 'utf8').startsWith('#!/usr/bin/env node\n')).toBe(true)
    expect(binPath).toMatch(/\.js$/u)
  })

  it('библиотека, которую он импортирует, лежит рядом', () => {
    const cli = readFileSync(new URL(binPath ?? '', ROOT), 'utf8')
    const imported = /from '\.\/(sourcemap-upload\.js)'/u.exec(cli)?.[1]
    expect(imported).toBe('sourcemap-upload.js')
    expect(existsSync(new URL(`dist/runtime/${imported ?? ''}`, ROOT))).toBe(true)
  })

  it('module.mjs запускает тот же файл: путь из resolver.resolve совпадает с bin', () => {
    const moduleSource = readFileSync(new URL('dist/module.mjs', ROOT), 'utf8')
    const relative = /uploaderFile: resolver\.resolve\("(\.\/runtime\/[^"]+)"\)/u.exec(moduleSource)?.[1]
    expect(relative).toBeDefined()
    expect(new URL(relative ?? '', new URL('dist/', ROOT)).href).toBe(new URL(binPath ?? '', ROOT).href)
  })
})
