import { cp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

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
import { makeIsolatedTmpDir, makeTmpDir, removeTmpDir } from './helpers/tmp-dir'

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
  run: (overrides?: { argv?: string[]; env?: Record<string, string | undefined> }) => Promise<number>
}

/* Менеджер плагина подменён: чем он закончил `createRelease` и `uploadSourcemaps`, решает тест (бросить может и сам шаг). */
function harness(steps: {
  createRelease?: (fail: Fail) => void | Promise<void>
  upload?: (fail: Fail) => UploadResult | Promise<UploadResult>
  loadCore?: () => Promise<never>
}): Harness {
  const calls: string[] = []
  const out: string[] = []
  const err: string[] = []
  const env: Record<string, string | undefined> = { SENTRY_AUTH_TOKEN: TOKEN }
  const globFiles = globOfPair()
  const createManager = vi.fn((options: ManagerOptions) => {
    function fail(message: string): void {
      options.errorHandler(new Error(message))
    }
    return {
      async createRelease() {
        calls.push('createRelease')
        await steps.createRelease?.(fail)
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
      release: manifest.release,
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

interface LoadedUploader {
  loadBuildPluginCore: () => Promise<{ copy?: string }>
}

describe('loadBuildPluginCore: берёт @sentry/bundler-plugins от @sentry/vite-plugin, а не первый попавшийся', () => {
  let tree: string

  beforeEach(async () => {
    tree = await makeIsolatedTmpDir('load-core')
  })

  afterEach(async () => {
    await removeTmpDir(tree)
  })

  const uploaderSource = fileURLToPath(new URL('../../src/runtime/sourcemap-upload.js', import.meta.url))

  async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
    for (const [name, content] of Object.entries(files)) {
      await mkdir(join(root, name, '..'), { recursive: true })
      await writeFile(join(root, name), content)
    }
  }

  const bundlerPackage = JSON.stringify({
    name: '@sentry/bundler-plugins',
    type: 'module',
    exports: { './package.json': './package.json', './core': { import: './build/esm/core/index.js' } },
  })

  /* Установка как у bun/npm: загрузчик лежит в пакете nuxt-sentry, рядом — peer `@sentry/vite-plugin` со своей копией зависимости. */
  async function install(root: string, extra: Record<string, string> = {}): Promise<string> {
    const modules = join(root, 'node_modules')
    await writeFiles(modules, {
      '@mttzzz/nuxt-sentry/package.json': JSON.stringify({ name: '@mttzzz/nuxt-sentry', type: 'module' }),
      '@sentry/vite-plugin/package.json': JSON.stringify({ name: '@sentry/vite-plugin', version: '11.15.0' }),
      '@sentry/vite-plugin/node_modules/@sentry/bundler-plugins/package.json': bundlerPackage,
      '@sentry/vite-plugin/node_modules/@sentry/bundler-plugins/build/esm/core/index.js':
        "export const copy = 'vite-plugin'\n",
      '@sentry/bundler-plugins/package.json': bundlerPackage,
      '@sentry/bundler-plugins/build/esm/core/index.js': "export const copy = 'hoisted'\n",
      ...extra,
    })
    const runtime = join(modules, '@mttzzz/nuxt-sentry/dist/runtime')
    await mkdir(runtime, { recursive: true })
    await cp(uploaderSource, join(runtime, 'sourcemap-upload.js'))
    return join(runtime, 'sourcemap-upload.js')
  }

  async function loadFrom(file: string): Promise<LoadedUploader> {
    return (await import(/* @vite-ignore */ pathToFileURL(file).href)) as LoadedUploader
  }

  it('загружает копию, лежащую у @sentry/vite-plugin, даже если выше по дереву лежит другая', async () => {
    const uploader = await loadFrom(await install(tree))
    const core = await uploader.loadBuildPluginCore()
    expect(core.copy).toBe('vite-plugin')
  })

  it('без @sentry/vite-plugin в дереве — понятная ошибка, а не молчаливый запуск не того кода', async () => {
    const file = await install(tree)
    await removeTmpDir(join(tree, 'node_modules/@sentry/vite-plugin'))
    const uploader = await loadFrom(file)
    await expect(uploader.loadBuildPluginCore()).rejects.toThrow(/@sentry\/vite-plugin/u)
  })

  it("без exports['./core'].import у bundler-plugins — TypeError с путём пакета", async () => {
    const uploader = await loadFrom(
      await install(tree, {
        '@sentry/vite-plugin/node_modules/@sentry/bundler-plugins/package.json': JSON.stringify({
          name: '@sentry/bundler-plugins',
          exports: { './package.json': './package.json' },
        }),
      }),
    )
    await expect(uploader.loadBuildPluginCore()).rejects.toThrow(/exports\['\.\/core'\]\.import/u)
  })
})
