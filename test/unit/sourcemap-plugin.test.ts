import { fstatSync } from 'node:fs'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import type { Nuxt } from '@nuxt/schema'
import { type Mock, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  type StartDeferredUploadOptions,
  buildUploadManifest,
  deferredPluginOptions,
  deferredUploadFile,
  deferredUploadVitePlugin,
  forgetPreviousUpload,
  hideClientSourcemaps,
  inlinePluginOptions,
  startDeferredUpload,
  uploadReleaseOptions,
} from '../../src/sourcemap-plugin'
import { makeTmpDir, removeTmpDir } from './helpers/tmp-dir'

const TOKEN = 'sntrys_unit_secret_token'
const identity = { org: 'pushka-biz', project: 'fixture', release: 'rel-1' }

beforeEach(() => {
  vi.stubEnv('SENTRY_AUTH_TOKEN', TOKEN)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('deferredUploadFile: режим включается переменной SENTRY_DEFERRED_UPLOAD_FILE', () => {
  it('не задана, пустая или из пробелов — режим выключен', () => {
    expect(deferredUploadFile({})).toBeUndefined()
    expect(deferredUploadFile({ SENTRY_DEFERRED_UPLOAD_FILE: '' })).toBeUndefined()
    expect(deferredUploadFile({ SENTRY_DEFERRED_UPLOAD_FILE: '  ' })).toBeUndefined()
  })

  it('абсолютный путь остаётся как есть (без пробелов по краям), относительный — абсолютным от cwd', () => {
    expect(deferredUploadFile({ SENTRY_DEFERRED_UPLOAD_FILE: ' /tmp/up/manifest.json ' })).toBe('/tmp/up/manifest.json')
    expect(deferredUploadFile({ SENTRY_DEFERRED_UPLOAD_FILE: 'up/manifest.json' })).toBe(resolve('up/manifest.json'))
  })
})

describe('опции плагина: обычный и отдельный режимы', () => {
  it('обычный: плагин сам грузит карты и убирает их из вывода — как было до 0.19.0', () => {
    expect(inlinePluginOptions(identity)).toEqual({
      org: 'pushka-biz',
      project: 'fixture',
      authToken: TOKEN,
      silent: true,
      telemetry: false,
      sourcemaps: { deleteSourcemapsAfterUpload: true },
      release: { name: 'rel-1', setCommits: { auto: true, ignoreMissing: true }, deploy: { env: 'production' } },
    })
  })

  it('обычный без SENTRY_RELEASE: ключа release нет, плагин выбирает имя сам', () => {
    expect(inlinePluginOptions({ ...identity, release: undefined })).not.toHaveProperty('release')
  })

  it('отдельный: ни загрузки, ни release/set-commits/deploy, карты остаются на диске', () => {
    expect(deferredPluginOptions(identity)).toEqual({
      org: 'pushka-biz',
      project: 'fixture',
      authToken: TOKEN,
      silent: true,
      telemetry: false,
      sourcemaps: { upload: false, deleteSourcemapsAfterUpload: false },
      release: { name: 'rel-1', create: false, finalize: false, setCommits: false, deploy: false },
    })
  })

  it('отдельный: inject не трогается — плагин по-прежнему вписывает релиз в чанки', () => {
    expect(deferredPluginOptions(identity).release).not.toHaveProperty('inject')
  })

  it('отдельный без SENTRY_RELEASE: релиз-вызовы всё равно выключены, имя берёт плагин', () => {
    const { release } = deferredPluginOptions({ ...identity, release: undefined })
    expect(release).toEqual({ create: false, finalize: false, setCommits: false, deploy: false })
  })

  it('общее у режимов совпадает: org, project, токен, тишина, без телеметрии плагина', () => {
    const { org, project, authToken, silent, telemetry } = inlinePluginOptions(identity)
    expect(deferredPluginOptions(identity)).toMatchObject({ org, project, authToken, silent, telemetry })
  })

  it('release манифеста — тот самый объект, что получает плагин в обычном режиме', () => {
    expect(buildUploadManifest(identity, undefined, ['/c']).release).toEqual(inlinePluginOptions(identity).release)
    expect(uploadReleaseOptions('rel-1')).toEqual(inlinePluginOptions(identity).release)
  })
})

describe('buildUploadManifest', () => {
  it('поля контракта и ничего лишнего; токена в манифесте нет', () => {
    const manifest = buildUploadManifest(identity, ' https://sentry.example.test ', ['/abs/client'])
    expect(manifest).toEqual({
      version: 1,
      org: 'pushka-biz',
      project: 'fixture',
      release: { name: 'rel-1', setCommits: { auto: true, ignoreMissing: true }, deploy: { env: 'production' } },
      url: 'https://sentry.example.test',
      dirs: ['/abs/client'],
    })
    expect(JSON.stringify(manifest)).not.toContain(TOKEN)
  })

  it('без релиза и без SENTRY_URL ключей release и url нет', () => {
    const manifest = buildUploadManifest({ ...identity, release: undefined }, '  ', ['/abs/client'])
    expect(Object.keys(manifest)).toEqual(['version', 'org', 'project', 'dirs'])
  })
})

/* Ровно то, чем `startDeferredUpload` пользуется у ChildProcess: pid, unref и подписка на ошибку запуска. */
interface FakeChild {
  pid: number | undefined
  unref: Mock<() => void>
  once: (event: string, handler: (error: Error) => void) => void
  /* Событие 'error' запуска. */
  fail: (error: Error) => void
}

function fakeChild(pid?: number): FakeChild {
  const handlers: ((error: Error) => void)[] = []
  return {
    pid,
    unref: vi.fn<() => void>(),
    once(_event, handler) {
      handlers.push(handler)
    },
    fail(error) {
      for (const handler of handlers) {
        handler(error)
      }
    },
  }
}

interface FakeLogger {
  info: Mock<(message: string) => void>
  warn: Mock<(message: string) => void>
}

function fakeLogger(): FakeLogger {
  return { info: vi.fn<(message: string) => void>(), warn: vi.fn<(message: string) => void>() }
}

interface SpawnCall {
  command: string
  args: string[]
  options: { detached: boolean; stdio: [string, number, number] }
}

/* Подменяет `spawn`: запоминает вызов, отдаёт готового «потомка» или бросает. */
function fakeSpawn(outcome: FakeChild | Error): {
  spawnProcess: StartDeferredUploadOptions['spawnProcess']
  calls: SpawnCall[]
} {
  const calls: SpawnCall[] = []
  const spawnProcess = ((command: string, args: string[], options: SpawnCall['options']) => {
    calls.push({ command, args, options })
    if (outcome instanceof Error) {
      throw outcome
    }
    return outcome
  }) as unknown as StartDeferredUploadOptions['spawnProcess']
  return { spawnProcess, calls }
}

describe('startDeferredUpload: запуск загрузчика отдельным процессом', () => {
  let dir: string
  let file: string

  beforeEach(async () => {
    dir = await makeTmpDir('start-upload')
    file = join(dir, 'nested', 'manifest.json')
  })

  afterEach(async () => {
    await removeTmpDir(dir)
  })

  const manifest = buildUploadManifest(identity, undefined, ['/abs/client'])

  it('пишет манифест (создавая каталог), запускает обёртку в фоне и фиксирует pid', async () => {
    const child = fakeChild(4242)
    const { spawnProcess, calls } = fakeSpawn(child)
    const logger = fakeLogger()

    startDeferredUpload({
      file,
      manifest,
      uploaderFile: '/abs/dist/runtime/sourcemap-upload-cli.js',
      runtime: '/usr/bin/bun',
      spawnProcess,
      logger,
    })

    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(manifest)
    expect(await readFile(`${file}.pid`, 'utf8')).toBe('4242\n')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.command).toBe('/bin/sh')
    expect(calls[0]?.args).toEqual([
      '-c',
      '"$0" "$1" "$2"; echo $? > "$2.exit"',
      '/usr/bin/bun',
      '/abs/dist/runtime/sourcemap-upload-cli.js',
      file,
    ])
    expect(calls[0]?.options.detached).toBe(true)
    expect(child.unref).toHaveBeenCalledTimes(1)
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('ушла в фон: pid 4242'))
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining(`${file}.log`))
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('stdout и stderr — в журнал (дескриптор один, открыт на дозапись), stdin закрыт; в родителе дескриптор закрыт', async () => {
    const { spawnProcess, calls } = fakeSpawn(fakeChild(7))

    startDeferredUpload({ file, manifest, uploaderFile: '/u.js', spawnProcess, logger: fakeLogger() })

    const stdio = calls[0]?.options.stdio
    expect(stdio?.[0]).toBe('ignore')
    expect(typeof stdio?.[1]).toBe('number')
    expect(stdio?.[2]).toBe(stdio?.[1])
    expect(() => {
      fstatSync(stdio?.[1] ?? -1)
    }).toThrow()
    await stat(`${file}.log`)
  })

  it('рантайм по умолчанию — тот, на котором идёт сборка', () => {
    const { spawnProcess, calls } = fakeSpawn(fakeChild(7))

    startDeferredUpload({ file, manifest, uploaderFile: '/u.js', spawnProcess, logger: fakeLogger() })

    expect(calls[0]?.args[2]).toBe(process.execPath)
  })

  it('spawn бросил: причина в журнале, `.exit` = 1, предупреждение, сборка не падает; дескриптор журнала закрыт', async () => {
    const logger = fakeLogger()
    const { spawnProcess, calls } = fakeSpawn(new Error('spawn EAGAIN'))

    expect(() => {
      startDeferredUpload({ file, manifest, uploaderFile: '/u.js', spawnProcess, logger })
    }).not.toThrow()

    expect(await readFile(`${file}.exit`, 'utf8')).toBe('1\n')
    expect(await readFile(`${file}.log`, 'utf8')).toContain('spawn EAGAIN')
    await expect(stat(`${file}.pid`)).rejects.toThrow()
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('spawn EAGAIN'))
    expect(logger.info).not.toHaveBeenCalled()
    expect(() => {
      fstatSync(calls[0]?.options.stdio[1] ?? -1)
    }).toThrow()
  })

  it('запуск не удался асинхронно (pid не выдан, событие error): то же — `.exit` = 1 и предупреждение', async () => {
    const logger = fakeLogger()
    const child = fakeChild()
    const { spawnProcess } = fakeSpawn(child)
    startDeferredUpload({ file, manifest, uploaderFile: '/u.js', spawnProcess, logger })
    expect(logger.info).not.toHaveBeenCalled()
    expect(child.unref).not.toHaveBeenCalled()

    child.fail(new Error('spawn /bin/sh ENOENT'))

    expect(await readFile(`${file}.exit`, 'utf8')).toBe('1\n')
    expect(await readFile(`${file}.log`, 'utf8')).toContain('ENOENT')
    await expect(stat(`${file}.pid`)).rejects.toThrow()
    expect(logger.warn).toHaveBeenCalledTimes(1)
  })
})

describe('deferredUploadVitePlugin: когда запускать загрузчик', () => {
  const options = {
    ...identity,
    file: '/abs/up/manifest.json',
    uploaderFile: '/abs/dist/runtime/sourcemap-upload-cli.js',
  }

  function startSpy(): Mock<(startOptions: StartDeferredUploadOptions) => void> {
    return vi.fn<(startOptions: StartDeferredUploadOptions) => void>()
  }

  it('только в сборке и только в клиентском окружении Vite, после записи всех файлов', () => {
    const plugin = deferredUploadVitePlugin(options, startSpy())
    expect(plugin.name).toBe('@mttzzz/nuxt-sentry:deferred-upload')
    expect(plugin.apply).toBe('build')
    expect(plugin.applyToEnvironment({ name: 'client' })).toBe(true)
    expect(plugin.applyToEnvironment({ name: 'ssr' })).toBe(false)
    expect(plugin.writeBundle.order).toBe('post')
  })

  it('запускает один раз за сборку: второй выход (output: []) загрузчик не плодит', () => {
    const start = startSpy()
    const plugin = deferredUploadVitePlugin(options, start)

    plugin.writeBundle.handler({ dir: '/abs/.nuxt/dist/client' })
    plugin.writeBundle.handler({ dir: '/abs/.nuxt/dist/client-legacy' })

    expect(start).toHaveBeenCalledTimes(1)
    expect(start).toHaveBeenCalledWith({
      file: '/abs/up/manifest.json',
      uploaderFile: '/abs/dist/runtime/sourcemap-upload-cli.js',
      manifest: buildUploadManifest(options, undefined, ['/abs/.nuxt/dist/client']),
    })
  })

  it('SENTRY_URL сборки уходит в манифест', () => {
    const start = startSpy()

    deferredUploadVitePlugin({ ...options, url: 'https://sentry.example.test' }, start).writeBundle.handler({
      dir: '/c',
    })

    expect(start.mock.calls[0]?.[0].manifest.url).toBe('https://sentry.example.test')
  })

  it('вывод без каталога (output.file) — не клиентская сборка Nuxt: загрузчик не запускается', () => {
    const start = startSpy()

    deferredUploadVitePlugin(options, start).writeBundle.handler({})

    expect(start).not.toHaveBeenCalled()
  })

  it('сбой записи манифеста (start бросил) сборку не роняет', () => {
    const start = startSpy()
    start.mockImplementation(() => {
      throw new Error('EACCES: manifest')
    })

    expect(() => {
      deferredUploadVitePlugin(options, start).writeBundle.handler({ dir: '/c' })
    }).not.toThrow()
  })
})

describe('hideClientSourcemaps', () => {
  function nuxtWith(client: unknown, viteSourcemap?: unknown): Pick<Nuxt, 'options'> {
    return {
      options: {
        sourcemap: { client, server: true },
        vite: viteSourcemap === undefined ? {} : { build: { sourcemap: viteSourcemap } },
      },
    } as unknown as Pick<Nuxt, 'options'>
  }

  it("sourcemap.client: true и не заданный → 'hidden'; 'hidden' и false остаются как есть", () => {
    for (const [before, after] of [
      [true, 'hidden'],
      [undefined, 'hidden'],
      ['hidden', 'hidden'],
      [false, false],
    ] as const) {
      const nuxt = nuxtWith(before)
      hideClientSourcemaps(nuxt)
      expect(nuxt.options.sourcemap.client).toBe(after)
    }
  })

  it("vite.build.sourcemap: true тоже → 'hidden' (Nuxt берёт его раньше sourcemap.client); остальное не трогается", () => {
    for (const [before, after] of [
      [true, 'hidden'],
      ['hidden', 'hidden'],
      [false, false],
      ['inline', 'inline'],
    ] as const) {
      const nuxt = nuxtWith('hidden', before)
      hideClientSourcemaps(nuxt)
      expect(nuxt.options.vite.build?.sourcemap).toBe(after)
    }
  })

  it('серверные карты не трогает', () => {
    const nuxt = nuxtWith(true)
    hideClientSourcemaps(nuxt)
    expect(nuxt.options.sourcemap.server).toBe(true)
  })
})

describe('forgetPreviousUpload', () => {
  it('убирает `.exit` и `.pid` прошлой сборки; манифест и журнал остаются', async () => {
    const dir = await makeTmpDir('forget-upload')
    try {
      const file = join(dir, 'manifest.json')
      for (const suffix of ['', '.log', '.pid', '.exit']) {
        await writeFile(`${file}${suffix}`, 'x')
      }

      forgetPreviousUpload(file)

      await expect(stat(`${file}.exit`)).rejects.toThrow()
      await expect(stat(`${file}.pid`)).rejects.toThrow()
      await stat(file)
      await stat(`${file}.log`)
      expect(() => {
        forgetPreviousUpload(file)
      }).not.toThrow()
    } finally {
      await removeTmpDir(dir)
    }
  })
})
