import { resolvePath } from '@nuxt/kit'
import type { Nuxt } from '@nuxt/schema'
import type { NitroBuildConfig, NitroBuildPlugin } from 'nitro/types'

import { stripServerSourcemaps } from './strip-sourcemaps'

/* Имена файлов вывода Nitro: главный entry сервера и отдельный вход Sentry рядом с ним. */
const MAIN_FILE = 'index.mjs'
const INSTRUMENT_NAME = 'instrument.server'
const INSTRUMENT_FILE = `${INSTRUMENT_NAME}.mjs`

/* Сборщики Nitro 3, которым можно добавить второй вход: rolldown (по умолчанию), rollup и bun. */
const SECOND_ENTRY_BUILDERS: Record<string, true> = { rolldown: true, rollup: true, bun: true }

/* Минимум от чанка Rollup-интерфейса, который читают хуки ниже (rolldown, rollup и контейнер bun-сборщика Nitro отдают его же). */
interface OutputChunk {
  type: string
  isEntry?: boolean
  fileName: string
}

/*
 * Второй вход сборки — `instrument.server.mjs` — и импорт его ПЕРВЫМ в главном entry-чанке `index.mjs`.
 *
 * Почему не просто модуль в графе. Init Sentry нужен ДО любого кода приложения: SDK оборачивает Bun.serve, а ошибка при
 * старте приложения должна попасть в Sentry. Обычный импорт (в том числе polyfills Nitro — «модули перед entry сервера»)
 * порядка не гарантирует: сборщики Nitro 3 режут граф на чанки, и модуль, достижимый только из entry, остаётся в entry-чанке,
 * а тело entry-чанка исполняется ПОСЛЕ чанков, которые он импортирует — всего Nitro (h3, srvx, плагины приложения). Замер на
 * playground: у rolldown и у bun `Sentry.isInitialized()` в момент исполнения модуля плагина приложения был `false` (rolldown:
 * «Without strictExecutionOrder a module in an entry chunk runs after the common chunks that the entry imports»).
 *
 * Что делаем. Отдельный вход делит чанки с остальной сборкой по тому, какие входы их достигают: модули Sentry достижимы из
 * обоих входов, код приложения (Nitro, h3, плагины) — только из главного, и общие чанки входа Sentry кода приложения не
 * содержат. Дальше порядок задаёт сам рантайм: первый импорт `index.mjs` — `./instrument.server.mjs`, строкой в готовом чанке
 * (renderChunk), после всей раскладки по чанкам. Так модуль до 1.0 работал на Rollup Nitro 2.
 *
 * Эмит чанка из плагина (`emitFile({ type: 'chunk' })`, как в 0.x) не годится: bun-сборщик Nitro эмитит только ассеты
 * с готовым содержимым, а rolldown с фиксированным `entryFileNames` отдавал чанку чужое имя. Поэтому вход добавляется в
 * конфиг сборщика (хук `build:config`), а имена — одним шаблоном: у rolldown/rollup функция `entryFileNames`, у Bun
 * `naming.entry` — шаблон по имени файла входа, и главный чанк (`bun.mjs`, `bun-entry.mjs`…) плагин переименовывает
 * обратно в `index.mjs` до того, как Nitro запишет `nitro.json` (serverEntry) и файлы.
 */
export function instrumentEntryPlugin(): NitroBuildPlugin {
  return {
    name: '@mttzzz/nuxt-sentry:instrument-entry',
    renderChunk(code: string, chunk: OutputChunk) {
      if (!chunk.isEntry || chunk.fileName === INSTRUMENT_FILE) {
        return null
      }
      return { code: `import './${INSTRUMENT_FILE}';\n${code}`, map: null }
    },
    generateBundle(_options: unknown, bundle: Record<string, OutputChunk>) {
      const main = Object.values(bundle).find(
        (item) => item.type === 'chunk' && item.isEntry && item.fileName !== INSTRUMENT_FILE,
      )
      if (main && main.fileName !== MAIN_FILE) {
        delete bundle[main.fileName]
        main.fileName = MAIN_FILE
        bundle[MAIN_FILE] = main
      }
    },
  }
}

/* Поля конфига rolldown/rollup, которые меняем: вход (строка, массив или объект) и шаблон имени входного файла. */
interface BundlerConfig {
  input?: string | string[] | Record<string, string>
  output?: { entryFileNames?: unknown }
}

export function addInstrumentEntry(config: NitroBuildConfig, instrumentFile: string): void {
  if (config.builder === 'bun') {
    const { bun } = config
    bun.entrypoints = [...(bun.entrypoints ?? []), instrumentFile]
    bun.naming = { ...(typeof bun.naming === 'object' ? bun.naming : {}), entry: '[name].mjs' }
    return
  }
  const bundler: BundlerConfig | undefined = config.rolldown ?? config.rollup
  if (!bundler) {
    return
  }
  const main = typeof bundler.input === 'string' ? bundler.input : undefined
  if (main === undefined) {
    throw new Error('[nuxt-sentry] вход сборки Nitro — не строка: добавить отдельный вход Sentry нельзя')
  }
  bundler.input = { index: main, [INSTRUMENT_NAME]: instrumentFile }
  bundler.output = {
    ...bundler.output,
    entryFileNames: (chunk: { name: string }) => (chunk.name === INSTRUMENT_NAME ? INSTRUMENT_FILE : MAIN_FILE),
  }
}

/*
 * Серверная часть сборки: основной сервер Nitro 3 (`.output/server`) в production-сборке.
 *
 * Init Sentry — вторым входом сборки (instrumentEntryPlugin). Остальные случаи: однофайловая сборка (inlineDynamicImports)
 * и сборщики без второго входа (rspack, vite) — init идёт модулем в `polyfills` Nitro, который каждый entry Nitro
 * импортирует первым (`import '#nitro/virtual/polyfills'`): один чанк исполняет модули в порядке ESM.
 *
 * Меняется `nitro.options` основного сервера, а не конфиг, из которого Nitro собирает prerender-воркер (`_config`):
 * в воркере, который живёт только на время сборки, Sentry не нужен. Свежие массивы, а не `push`: у опций без своих
 * значений массив может быть общим умолчанием Nitro.
 *
 * Серверные карты (каталог сервера после сборки Nitro, хук `compiled`) — мёртвый груз в образе; подробности в
 * strip-sourcemaps.ts.
 *
 * Только production: в dev OTEL шумит и Sentry всё равно отключён через NODE_ENV-гейт.
 */
export function setupServerBuild(nuxt: Nuxt, instrumentPath: string): void {
  nuxt.hook('nitro:init', async (nitro) => {
    if (process.env.NODE_ENV !== 'production') {
      return
    }
    const instrumentFile = await resolvePath(instrumentPath)
    const { builder, inlineDynamicImports } = nitro.options
    /* Второй вход нужен только при раскладке на чанки: однофайловая сборка (inlineDynamicImports) исполняет модули в порядке ESM. */
    if (typeof builder === 'string' && Object.hasOwn(SECOND_ENTRY_BUILDERS, builder) && !inlineDynamicImports) {
      nitro.options.buildPlugins = [...nitro.options.buildPlugins, instrumentEntryPlugin()]
      nitro.hooks.hook('build:config', (_nitro, config) => {
        addInstrumentEntry(config, instrumentFile)
      })
    } else {
      nitro.options.polyfills = [...nitro.options.polyfills, instrumentFile]
    }
    nitro.hooks.hook('compiled', async () => {
      await stripServerSourcemaps(nitro.options.output.serverDir)
    })
  })
}
