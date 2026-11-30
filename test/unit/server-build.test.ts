import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  stripServerSourcemaps: vi.fn(() => Promise.resolve(0)),
}))

vi.mock('@nuxt/kit', () => ({
  /* Реальный resolvePath достраивает расширение найденного файла; в тесте пути лежат только в памяти. */
  resolvePath: (path: string) => Promise.resolve(`${path}.js`),
  useLogger: () => ({ info: vi.fn() }),
}))
vi.mock('../../src/strip-sourcemaps', () => ({ stripServerSourcemaps: mocks.stripServerSourcemaps }))

const { addInstrumentEntry, instrumentEntryPlugin, setupServerBuild } = await import('../../src/server-build')

interface Chunk {
  type: string
  isEntry?: boolean
  fileName: string
}
interface Hooks {
  renderChunk: (code: string, chunk: Chunk) => { code: string; map: null } | null
  generateBundle: (options: unknown, bundle: Record<string, Chunk>) => void
}

const INSTRUMENT = '/pkg/dist/runtime/instrument.server.js'

describe('instrumentEntryPlugin.renderChunk', () => {
  const { renderChunk } = instrumentEntryPlugin() as unknown as Hooks

  it('в главный entry-чанк первым импортом дописывается ./instrument.server.mjs', () => {
    const rendered = renderChunk('globalThis.__nitro_main__ = import.meta.url;\nimport "./_libs/x.mjs";', {
      type: 'chunk',
      isEntry: true,
      fileName: 'index.mjs',
    })
    expect(rendered?.code.startsWith("import './instrument.server.mjs';\nglobalThis.__nitro_main__")).toBe(true)
    expect(rendered?.map).toBeNull()
  })

  it('сам instrument-чанк и обычные чанки (ленивые маршруты, libs) не трогаются', () => {
    expect(renderChunk('x', { type: 'chunk', isEntry: true, fileName: 'instrument.server.mjs' })).toBeNull()
    expect(renderChunk('x', { type: 'chunk', isEntry: false, fileName: '_chunks/route.mjs' })).toBeNull()
  })
})

describe('instrumentEntryPlugin.generateBundle (Bun: имя входа — шаблон по имени файла)', () => {
  const { generateBundle } = instrumentEntryPlugin() as unknown as Hooks

  it('главный чанк bun.mjs переименовывается в index.mjs: и ключ бандла, и fileName', () => {
    const main: Chunk = { type: 'chunk', isEntry: true, fileName: 'bun.mjs' }
    const instrument: Chunk = { type: 'chunk', isEntry: true, fileName: 'instrument.server.mjs' }
    const shared: Chunk = { type: 'chunk', isEntry: false, fileName: '_chunks/bun-abc.mjs' }
    const bundle: Record<string, Chunk> = {
      'bun.mjs': main,
      'instrument.server.mjs': instrument,
      '_chunks/bun-abc.mjs': shared,
    }

    generateBundle({}, bundle)

    expect(Object.keys(bundle).toSorted()).toEqual(['_chunks/bun-abc.mjs', 'index.mjs', 'instrument.server.mjs'])
    expect(bundle['index.mjs']).toBe(main)
    expect(main.fileName).toBe('index.mjs')
    expect(instrument.fileName).toBe('instrument.server.mjs')
  })

  it('главный чанк уже index.mjs (rolldown, rollup) — бандл не меняется', () => {
    const main: Chunk = { type: 'chunk', isEntry: true, fileName: 'index.mjs' }
    const bundle: Record<string, Chunk> = { 'index.mjs': main }
    generateBundle({}, bundle)
    expect(bundle).toEqual({ 'index.mjs': main })
  })
})

describe('addInstrumentEntry', () => {
  it('rolldown: вход — объект {index, instrument.server}, имена файлов — функция entryFileNames; прочий output цел', () => {
    const rolldown = { input: '/nitro/presets/bun/runtime/bun', output: { format: 'esm', entryFileNames: 'index.mjs' } }
    addInstrumentEntry({ builder: 'rolldown', rolldown } as never, INSTRUMENT)

    expect(rolldown.input).toEqual({ index: '/nitro/presets/bun/runtime/bun', 'instrument.server': INSTRUMENT })
    expect(rolldown.output.format).toBe('esm')
    const names = rolldown.output.entryFileNames as unknown as (chunk: { name: string }) => string
    expect(names({ name: 'instrument.server' })).toBe('instrument.server.mjs')
    expect(names({ name: 'index' })).toBe('index.mjs')
  })

  it('rollup: то же самое для конфига rollup', () => {
    const rollup = { input: '/entry', output: {} }
    addInstrumentEntry({ builder: 'rollup', rollup } as never, INSTRUMENT)
    expect(rollup.input).toEqual({ index: '/entry', 'instrument.server': INSTRUMENT })
  })

  it('bun: entrypoints дополняется instrument, naming.entry — шаблон, chunk и asset сохранены', () => {
    const bun = {
      entrypoints: ['/entry'],
      naming: { entry: 'index.mjs', chunk: '_chunks/[name]-[hash].mjs', asset: '_assets/[name]-[hash].[ext]' },
    }
    addInstrumentEntry({ builder: 'bun', bun } as never, INSTRUMENT)

    expect(bun.entrypoints).toEqual(['/entry', INSTRUMENT])
    expect(bun.naming).toEqual({
      entry: '[name].mjs',
      chunk: '_chunks/[name]-[hash].mjs',
      asset: '_assets/[name]-[hash].[ext]',
    })
  })

  it('вход сборки не строка — понятная ошибка, а не тихая порча конфига', () => {
    expect(() => {
      addInstrumentEntry({ builder: 'rolldown', rolldown: { input: ['/a', '/b'] } } as never, INSTRUMENT)
    }).toThrow('вход сборки Nitro')
  })
})

/* Минимум от Nuxt и Nitro: setupServerBuild вешается на nitro:init, дальше работает с опциями и хуками Nitro. */
function makeNuxtAndNitro(options: Record<string, unknown>) {
  const nitroHooks = new Map<string, (...args: unknown[]) => unknown>()
  const nitro = {
    options: {
      builder: 'rolldown',
      inlineDynamicImports: false,
      buildPlugins: [] as unknown[],
      polyfills: ['#nitro/runtime/polyfills/fast-response'],
      output: { serverDir: '/proj/.output/server/' },
      ...options,
    },
    hooks: { hook: (name: string, handler: (...args: unknown[]) => unknown) => nitroHooks.set(name, handler) },
  }
  let init: ((nitro: unknown) => unknown) | undefined
  const nuxt = {
    hook: (name: string, handler: (nitro: unknown) => unknown) => {
      if (name === 'nitro:init') {
        init = handler
      }
    },
  }
  return { nuxt, nitro, nitroHooks, runInit: () => Promise.resolve(init?.(nitro)) }
}

describe('setupServerBuild', () => {
  beforeEach(() => {
    mocks.stripServerSourcemaps.mockClear()
    vi.stubEnv('NODE_ENV', 'production')
  })

  it.each(['rolldown', 'rollup', 'bun'])(
    'сборщик %s: второй вход — плагин и хук build:config, polyfills не трогаются',
    async (builder) => {
      const { nuxt, nitro, nitroHooks, runInit } = makeNuxtAndNitro({ builder })
      setupServerBuild(nuxt as never, '/pkg/dist/runtime/instrument.server')
      await runInit()

      expect(nitro.options.buildPlugins).toHaveLength(1)
      expect(nitro.options.polyfills).toEqual(['#nitro/runtime/polyfills/fast-response'])
      expect(nitroHooks.has('build:config')).toBe(true)
      expect(nitroHooks.has('compiled')).toBe(true)
    },
  )

  it('build:config получает instrument-файл с расширением, найденный resolvePath', async () => {
    const { nuxt, nitroHooks, runInit } = makeNuxtAndNitro({ builder: 'rolldown' })
    setupServerBuild(nuxt as never, '/pkg/dist/runtime/instrument.server')
    await runInit()

    const rolldown = { input: '/entry', output: {} }
    await nitroHooks.get('build:config')?.({}, { builder: 'rolldown', rolldown })
    expect(rolldown.input).toEqual({ index: '/entry', 'instrument.server': '/pkg/dist/runtime/instrument.server.js' })
  })

  it('однофайловая сборка (inlineDynamicImports): init — polyfill Nitro (свежий массив), второго входа нет', async () => {
    const { nuxt, nitro, nitroHooks, runInit } = makeNuxtAndNitro({ inlineDynamicImports: true })
    const defaults = nitro.options.polyfills
    setupServerBuild(nuxt as never, '/pkg/dist/runtime/instrument.server')
    await runInit()

    expect(nitro.options.polyfills).toEqual([
      '#nitro/runtime/polyfills/fast-response',
      '/pkg/dist/runtime/instrument.server.js',
    ])
    expect(nitro.options.polyfills).not.toBe(defaults)
    expect(defaults).toHaveLength(1)
    expect(nitro.options.buildPlugins).toHaveLength(0)
    expect(nitroHooks.has('build:config')).toBe(false)
  })

  it('сборщик без второго входа (rspack): init — polyfill Nitro', async () => {
    const { nuxt, nitro, runInit } = makeNuxtAndNitro({ builder: 'rspack' })
    setupServerBuild(nuxt as never, '/pkg/dist/runtime/instrument.server')
    await runInit()
    expect(nitro.options.polyfills).toContain('/pkg/dist/runtime/instrument.server.js')
    expect(nitro.options.buildPlugins).toHaveLength(0)
  })

  it('не production (dev, nuxi prepare): ничего не меняется и хуков нет', async () => {
    vi.stubEnv('NODE_ENV', 'development')
    const { nuxt, nitro, nitroHooks, runInit } = makeNuxtAndNitro({})
    setupServerBuild(nuxt as never, '/pkg/dist/runtime/instrument.server')
    await runInit()

    expect(nitro.options.buildPlugins).toHaveLength(0)
    expect(nitro.options.polyfills).toHaveLength(1)
    expect(nitroHooks.size).toBe(0)
  })

  it('compiled: серверные карты чистятся в каталоге вывода основной сборки, а не в .output по умолчанию', async () => {
    const { nuxt, nitroHooks, runInit } = makeNuxtAndNitro({ output: { serverDir: '/custom/out/server/' } })
    setupServerBuild(nuxt as never, '/pkg/dist/runtime/instrument.server')
    await runInit()
    await nitroHooks.get('compiled')?.()
    expect(mocks.stripServerSourcemaps).toHaveBeenCalledWith('/custom/out/server/')
  })
})
