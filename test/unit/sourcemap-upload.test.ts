import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { type Mock, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  EXIT_FAILED,
  EXIT_UPLOADED,
  EXIT_USAGE,
  UsageError,
  collectArtifacts,
  readManifest,
  runUpload,
} from '../../src/runtime/sourcemap-upload.js'
import { makeTmpDir, removeTmpDir } from './helpers/tmp-dir'

const TOKEN = 'sntrys_unit_secret_token'

const manifest = {
  version: 1,
  org: 'pushka-biz',
  project: 'fixture',
  release: { name: 'rel-1', setCommits: { auto: true, ignoreMissing: true }, deploy: { env: 'production' } },
  url: 'https://sentry.example.test',
  dirs: ['/abs/client-a', '/abs/client-b'],
}

let dir: string
let manifestPath: string

async function writeManifest(value: unknown): Promise<void> {
  await writeFile(manifestPath, typeof value === 'string' ? value : JSON.stringify(value))
}

beforeEach(async () => {
  dir = await makeTmpDir('uploader')
  manifestPath = join(dir, 'manifest.json')
  await writeManifest(manifest)
})

afterEach(async () => {
  await removeTmpDir(dir)
})

describe('readManifest', () => {
  it('читает манифест контракта', async () => {
    expect(await readManifest(manifestPath)).toEqual(manifest)
  })

  it('release и url необязательны', async () => {
    const minimal = { version: 1, org: 'o', project: 'p', dirs: ['/d'] }
    await writeManifest(minimal)
    expect(await readManifest(manifestPath)).toEqual(minimal)
  })

  it('нет файла — UsageError', async () => {
    await expect(readManifest(join(dir, 'нет.json'))).rejects.toBeInstanceOf(UsageError)
  })

  it('не JSON — UsageError', async () => {
    await writeManifest('{oops')
    await expect(readManifest(manifestPath)).rejects.toThrow(/не JSON/u)
  })

  it.each([
    ['версия не 1', { ...manifest, version: 2 }],
    ['нет org', { ...manifest, org: '' }],
    ['нет project', { ...manifest, project: undefined }],
    ['нет dirs', { ...manifest, dirs: undefined }],
    ['пустой dirs', { ...manifest, dirs: [] }],
    ['в dirs не строки', { ...manifest, dirs: ['/d', 5] }],
    ['url не строка', { ...manifest, url: 7 }],
    ['release без имени', { ...manifest, release: { setCommits: false } }],
    ['не объект', 'null'],
  ])('неверная форма (%s) — UsageError', async (_name, value) => {
    await writeManifest(value)
    await expect(readManifest(manifestPath)).rejects.toBeInstanceOf(UsageError)
  })
})

type GlobFiles = (patterns: string[], options: { root: string }) => Promise<string[]>

/* Каталог → два файла: js и его карта. */
function globOfPair(): Mock<GlobFiles> {
  return vi.fn<GlobFiles>((_patterns, { root }) => Promise.resolve([`${root}/a.js`, `${root}/a.js.map`]))
}

describe('collectArtifacts', () => {
  it('те же шаблоны, что у writeBundle плагина Sentry: js/mjs/cjs и карты в каждом каталоге', async () => {
    const globFiles = globOfPair()

    const files = await collectArtifacts(globFiles, ['/abs/client-a', '/abs/client-b'])

    expect(files).toEqual([
      '/abs/client-a/a.js',
      '/abs/client-a/a.js.map',
      '/abs/client-b/a.js',
      '/abs/client-b/a.js.map',
    ])
    expect(globFiles).toHaveBeenCalledTimes(2)
    expect(globFiles).toHaveBeenNthCalledWith(1, expect.any(Array), { root: '/abs/client-a' })
    expect(globFiles).toHaveBeenNthCalledWith(2, expect.any(Array), { root: '/abs/client-b' })
    expect(globFiles.mock.calls[0]?.[0]).toEqual([
      String.raw`/**/*.js?(\?*)?(#*)`,
      String.raw`/**/*.mjs?(\?*)?(#*)`,
      String.raw`/**/*.cjs?(\?*)?(#*)`,
      String.raw`/**/*.js.map?(\?*)?(#*)`,
      String.raw`/**/*.mjs.map?(\?*)?(#*)`,
      String.raw`/**/*.cjs.map?(\?*)?(#*)`,
    ])
  })
})

interface ManagerOptions {
  org: string
  project: string
  authToken: string
  url?: string
  telemetry: boolean
  silent: boolean
  release?: unknown
  errorHandler: (error: Error) => void
}

type Fail = (message: string) => void

type PluginDebug = (message: string, ...params: unknown[]) => void

interface UploadResult {
  uploaded: boolean
  uploadedSourceMapPaths: string[]
}

interface Harness {
  calls: string[]
  out: string[]
  err: string[]
  createManager: Mock<(options: ManagerOptions, meta: { buildTool: string; loggerPrefix: string }) => unknown>
  globFiles: Mock<GlobFiles>
  env: Record<string, string | undefined>
  pluginDebug: Mock<PluginDebug>
  run: (overrides?: { argv?: string[]; env?: Record<string, string | undefined> }) => Promise<number>
}

/* Менеджер плагина подменён: чем он закончил `createRelease` и `uploadSourcemaps`, решает тест (бросить может и сам шаг). */
function harness(steps: {
  createRelease?: (fail: Fail, debug: PluginDebug) => void | Promise<void>
  upload?: (fail: Fail) => UploadResult | Promise<UploadResult>
  loadCore?: () => Promise<never>
  withoutLogger?: boolean
}): Harness {
  const calls: string[] = []
  const out: string[] = []
  const err: string[] = []
  const env: Record<string, string | undefined> = { SENTRY_AUTH_TOKEN: TOKEN }
  const globFiles = globOfPair()
  /* Исходный `logger.debug` плагина: при `debug: false` он ничего не печатает. */
  const pluginDebug = vi.fn<PluginDebug>()
  const logger = steps.withoutLogger ? undefined : { debug: pluginDebug }
  const createManager = vi.fn((options: ManagerOptions) => {
    function fail(message: string): void {
      options.errorHandler(new Error(message))
    }
    return {
      logger,
      async createRelease() {
        calls.push('createRelease')
        /* Как внутренности плагина: `logger.debug` ищется у объекта в момент вызова, а не запоминается заранее. */
        await steps.createRelease?.(fail, (message, ...params) => {
          logger?.debug(message, ...params)
        })
      },
      async uploadSourcemaps(paths: string[]) {
        calls.push(`uploadSourcemaps:${String(paths.length)}`)
        return (await steps.upload?.(fail)) ?? { uploaded: true, uploadedSourceMapPaths: ['a.js.map', 'b.js.map'] }
      },
    }
  })
  const core = { createSentryBuildPluginManager: createManager, globFiles }
  let clock = 1000
  return {
    calls,
    out,
    err,
    createManager,
    globFiles,
    env,
    pluginDebug,
    run: (overrides = {}) =>
      runUpload({
        argv: overrides.argv ?? [manifestPath],
        env: overrides.env ?? env,
        loadCore: steps.loadCore ?? (() => Promise.resolve(core as never)),
        log: (line) => {
          out.push(line)
        },
        logError: (line) => {
          err.push(line)
        },
        now: () => {
          clock += 500
          return clock
        },
      }),
  }
}

describe('runUpload: код выхода и что делает загрузчик', () => {
  it('всё загружено без ошибок: 0, сводка с числом файлов и временем', async () => {
    const h = harness({})

    expect(await h.run()).toBe(EXIT_UPLOADED)

    expect(h.out.at(-1)).toMatch(/готово за 0\.5 с: файлов в сборке 4, карт загружено 2/u)
    expect(h.err).toEqual([])
  })

  it('менеджер плагина создаётся с опциями манифеста и токеном из окружения; токен в логе не печатается', async () => {
    const h = harness({})

    await h.run()

    expect(h.createManager).toHaveBeenCalledTimes(1)
    const [options, meta] = h.createManager.mock.calls[0] ?? []
    expect(options).toMatchObject({
      org: 'pushka-biz',
      project: 'fixture',
      authToken: TOKEN,
      url: 'https://sentry.example.test',
      telemetry: false,
      silent: false,
      release: { ...manifest.release, setCommits: { ...manifest.release.setCommits, shouldNotThrowOnFailure: true } },
    })
    expect(options?.errorHandler).toBeTypeOf('function')
    expect(meta).toEqual({ buildTool: 'vite', loggerPrefix: '[nuxt-sentry upload]' })
    expect([...h.out, ...h.err].join('\n')).not.toContain(TOKEN)
  })

  it('release, затем карты со всеми js и map из каталогов манифеста', async () => {
    const h = harness({})

    await h.run()

    expect(h.calls).toEqual(['createRelease', 'uploadSourcemaps:4'])
    expect(h.globFiles).toHaveBeenCalledTimes(2)
  })

  it('без release и url в манифесте менеджеру они не передаются — берёт плагин', async () => {
    await writeManifest({ version: 1, org: 'o', project: 'p', dirs: ['/d'] })
    const h = harness({})

    await h.run()

    const [options] = h.createManager.mock.calls[0] ?? []
    expect(options?.release).toBeUndefined()
    expect(options?.url).toBeUndefined()
  })

  it('release для менеджера: setCommits с shouldNotThrowOnFailure, остальное как в манифесте, сам манифест не тронут', async () => {
    const h = harness({})

    await h.run()

    const [options] = h.createManager.mock.calls[0] ?? []
    expect(options?.release).toStrictEqual({
      name: 'rel-1',
      setCommits: { auto: true, ignoreMissing: true, shouldNotThrowOnFailure: true },
      deploy: { env: 'production' },
    })
    expect(await readManifest(manifestPath)).toEqual(manifest)
  })

  it.each([
    ['setCommits: false', { name: 'rel-1', setCommits: false }],
    ['без setCommits (плагин сам ставит флаг)', { name: 'rel-1' }],
  ])('release с %s уходит менеджеру как есть', async (_name, release) => {
    await writeManifest({ ...manifest, release })
    const h = harness({})

    await h.run()

    const [options] = h.createManager.mock.calls[0] ?? []
    expect(options?.release).toStrictEqual(release)
  })

  it('сбой set-commits, который плагин пишет уровнем debug: одна строка в журнале, код 0, карты загружены', async () => {
    const h = harness({
      createRelease: (_fail, debug) => {
        debug(
          'An error occurred setting commits on release (this message can be ignored unless you commits on release are desired):',
          new Error('No repository integrations configured\nfor this organization.'),
        )
      },
    })

    expect(await h.run()).toBe(EXIT_UPLOADED)

    expect(h.out.filter((line) => line.includes('set-commits'))).toEqual([
      '[nuxt-sentry upload] set-commits не прошёл, на загрузку карт это не влияет: No repository integrations configured for this organization.',
    ])
    expect(h.err).toEqual([])
    expect(h.calls).toEqual(['createRelease', 'uploadSourcemaps:4'])
  })

  it('без сбоя set-commits строки про него в журнале нет', async () => {
    const h = harness({})
    await h.run()
    expect([...h.out, ...h.err].join('\n')).not.toContain('set-commits')
  })

  it('сбой set-commits не маскирует настоящую ошибку: она остаётся причиной кода 1', async () => {
    const h = harness({
      createRelease: (fail, debug) => {
        debug('An error occurred setting commits on release (…):', new Error('no repo'))
        fail('Failed to finalize release')
      },
    })

    expect(await h.run()).toBe(EXIT_FAILED)

    expect(h.out).toContainEqual(expect.stringContaining('set-commits не прошёл'))
    expect(h.err).toContainEqual(expect.stringContaining('ошибка: Failed to finalize release'))
  })

  it('прочие debug-сообщения плагина в журнал не попадают, исходному логгеру передаются', async () => {
    const h = harness({
      createRelease: (_fail, debug) => {
        debug('Release created:', { id: 1 })
      },
    })

    expect(await h.run()).toBe(EXIT_UPLOADED)

    expect(h.out.join('\n')).not.toContain('Release created')
    expect(h.pluginDebug).toHaveBeenCalledExactlyOnceWith('Release created:', { id: 1 })
  })

  it('менеджер без logger (другая версия плагина) загрузку не ломает', async () => {
    const h = harness({ withoutLogger: true })
    expect(await h.run()).toBe(EXIT_UPLOADED)
  })

  it('ничего не загружено (карт нет): 1 и причина в журнале', async () => {
    const h = harness({ upload: () => ({ uploaded: false, uploadedSourceMapPaths: [] }) })

    expect(await h.run()).toBe(EXIT_FAILED)

    expect(h.err.at(-1)).toMatch(/не удалось за .* с, файлов в сборке 4: карты не загружены/u)
  })

  it('ошибка в release при загруженных картах: 1, ошибка записана, карты всё равно загружены', async () => {
    const h = harness({
      createRelease: (fail) => {
        fail('Failed to list repositories: unexpected response format')
      },
    })

    expect(await h.run()).toBe(EXIT_FAILED)

    expect(h.err).toContainEqual(expect.stringContaining('ошибка: Failed to list repositories'))
    expect(h.err.at(-1)).toMatch(/файлов в сборке 4: ошибок: 1$/u)
    expect(h.err.at(-1)).not.toMatch(/карты не загружены/u)
    expect(h.calls).toContain('uploadSourcemaps:4')
  })

  it('ошибка загрузки карт: 1, обе причины в итоговой строке', async () => {
    const h = harness({
      upload: (fail) => {
        fail('upload timed out')
        return { uploaded: false, uploadedSourceMapPaths: [] }
      },
    })

    expect(await h.run()).toBe(EXIT_FAILED)

    expect(h.err.at(-1)).toMatch(/ошибок: 1; карты не загружены/u)
  })

  it('менеджер бросил: 1 и причина', async () => {
    const h = harness({
      createRelease: () => {
        throw new Error('socket hang up')
      },
    })

    expect(await h.run()).toBe(EXIT_FAILED)

    expect(h.err.at(-1)).toMatch(/сбой за .* socket hang up/u)
  })

  it('не нашёл пакет Sentry: 1', async () => {
    const h = harness({
      loadCore: () => Promise.reject(new Error("Cannot find module '@sentry/vite-plugin/package.json'")),
    })

    expect(await h.run()).toBe(EXIT_FAILED)

    expect(h.err.at(-1)).toMatch(/Cannot find module/u)
    expect(h.createManager).not.toHaveBeenCalled()
  })

  it('нет аргумента с манифестом: 2', async () => {
    const h = harness({})
    expect(await h.run({ argv: [] })).toBe(EXIT_USAGE)
    expect(h.err.at(-1)).toMatch(/использование: nuxt-sentry-upload/u)
    expect(h.createManager).not.toHaveBeenCalled()
  })

  it('манифеста нет на диске: 2', async () => {
    const h = harness({})
    expect(await h.run({ argv: [join(dir, 'нет.json')] })).toBe(EXIT_USAGE)
    expect(h.err.at(-1)).toMatch(/не прочитать/u)
  })

  it('манифест неверной формы: 2', async () => {
    await writeManifest({ version: 1 })
    const h = harness({})
    expect(await h.run()).toBe(EXIT_USAGE)
    expect(h.createManager).not.toHaveBeenCalled()
  })

  it('нет SENTRY_AUTH_TOKEN в окружении: 2, до обращения к Sentry', async () => {
    const h = harness({})
    expect(await h.run({ env: {} })).toBe(EXIT_USAGE)
    expect(h.err.at(-1)).toMatch(/нет SENTRY_AUTH_TOKEN/u)
    expect(h.createManager).not.toHaveBeenCalled()
  })

  it('пустой SENTRY_AUTH_TOKEN — то же, что нет токена: 2', async () => {
    const h = harness({})
    expect(await h.run({ env: { SENTRY_AUTH_TOKEN: '' } })).toBe(EXIT_USAGE)
    expect(h.createManager).not.toHaveBeenCalled()
  })

  it('телеметрия CLI выключается, если пользователь не решил иначе (явный 0 не перетирается)', async () => {
    const first = harness({})
    await first.run()
    expect(first.env.SENTRY_CLI_NO_TELEMETRY).toBe('1')

    const second = harness({})
    second.env.SENTRY_CLI_NO_TELEMETRY = '0'
    await second.run()
    expect(second.env.SENTRY_CLI_NO_TELEMETRY).toBe('0')
  })
})
