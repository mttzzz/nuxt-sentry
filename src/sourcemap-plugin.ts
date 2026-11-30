import { spawn } from 'node:child_process'
import { appendFileSync, closeSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve as resolvePath } from 'node:path'

import { useLogger } from '@nuxt/kit'
import type { Nuxt } from '@nuxt/schema'
import { type SentryVitePluginOptions, sentryVitePlugin } from '@sentry/vite-plugin'

import { stripClientSourcemaps } from './strip-sourcemaps'

/*
 * Загрузка карт в Sentry из production-сборки: два режима.
 *
 * Обычный — `@sentry/vite-plugin` грузит карты внутри `writeBundle` клиентской сборки (`inlinePluginOptions`), и сборка ждёт
 * Sentry: 6–10 с, а у ~4 % сборок ещё +29 с — npm-CLI `sentry`, который плагин исполняет в своём процессе, держит таймаут 30 с
 * на запрос и повторяет зависший.
 *
 * Отдельная загрузка (`SENTRY_DEFERRED_UPLOAD_FILE`, `setupDeferredUpload`): сборка в Sentry не ходит вовсе. Плагин только
 * вписывает в чанки debug-id и релиз, карты остаются в каталоге Vite (`<buildDir>/dist/client`, в образ он не упаковывается),
 * а когда клиентская сборка записана, модуль пишет манифест и запускает загрузчик (`runtime/sourcemap-upload.js`, bin
 * `nuxt-sentry-upload`) отдельным процессом. Он идёт параллельно со сборкой Nitro, пушем образа и публикацией на CDN. Дождаться
 * его до выкатки релиза — дело шаблона деплоя.
 *
 * Контракт с шаблоном. Файлы лежат рядом с манифестом (`file` — значение SENTRY_DEFERRED_UPLOAD_FILE):
 *   file        манифест: version, org, project, release?, url?, dirs. Токен в него не пишется — он остаётся в env.
 *   file.log    stdout и stderr загрузчика (дозапись)
 *   file.pid    PID оболочки-обёртки (/bin/sh)
 *   file.exit   код выхода загрузчика, пишет обёртка по его окончании: 0 — загружено, 1 — ошибка или нечего загружать,
 *               2 — неверный вызов (нет манифеста или SENTRY_AUTH_TOKEN)
 * Сбой загрузки не роняет ни сборку, ни выкатку: так и было.
 */

export const DEFERRED_UPLOAD_ENV = 'SENTRY_DEFERRED_UPLOAD_FILE'

/* Оболочка-обёртка: `$0` — рантайм сборки, `$1` — загрузчик, `$2` — манифест. Код выхода пишется, когда загрузчик закончил. */
const WRAPPER = '"$0" "$1" "$2"; echo $? > "$2.exit"'

export interface UploadRelease {
  name: string
  setCommits: { auto: true; ignoreMissing: true }
  deploy: { env: string }
}

export interface UploadManifest {
  version: 1
  org: string
  project: string
  release?: UploadRelease
  url?: string
  dirs: string[]
}

export interface UploadIdentity {
  org: string
  project: string
  release: string | undefined
}

/*
 * Release в Sentry создаётся только если SENTRY_RELEASE задан в env билда.
 * setCommits.auto → линкует коммиты от prev-release до current (suspect commits).
 * deploy.env=production → метит release как задеплоенный (Releases UI).
 * Один и тот же объект идёт в плагин при загрузке внутри сборки и в манифест загрузчика.
 */
export function uploadReleaseOptions(name: string): UploadRelease {
  return { name, setCommits: { auto: true, ignoreMissing: true }, deploy: { env: 'production' } }
}

/* Обычный режим: плагин сам грузит карты в `writeBundle`. */
export function inlinePluginOptions({ org, project, release }: UploadIdentity): SentryVitePluginOptions {
  return {
    org,
    project,
    authToken: process.env.SENTRY_AUTH_TOKEN,
    silent: true,
    telemetry: false,
    /*
     * Карты нужны Sentry на загрузке, а не рантайму: под стартует без --enable-source-maps, браузер их не запрашивает
     * (client.sourcemap — 'hidden'). Плагин (с 11.12) кладёт каждую карту на загрузку и убирает её из бандла ДО записи в
     * выходной каталог Vite — `delete bundle[mapFileName]` в generateBundle, — так что ни в `.output/public`, ни в образ, ни
     * на CDN карты не попадают вовсе. Карта 'visible' (client.sourcemap: true) переключается в 'hidden': без комментария
     * sourceMappingURL браузер её не запрашивает. До 0.16.0 карты удалял хук `nitro:build:public-assets`: глоб плагина
     * `.output/**\/*.map` срабатывал, когда `.output/public` ещё не существовало, и не находил ничего.
     */
    sourcemaps: { deleteSourcemapsAfterUpload: true },
    ...(release ? { release: uploadReleaseOptions(release) } : {}),
  }
}

/*
 * Отдельная загрузка: плагин остаётся ради вписывания debug-id и релиза в чанки, но ничего не загружает и не создаёт — ни
 * release, ни set-commits, ни deploy, ни карт: сборка делает ноль запросов к Sentry. `upload: false` штампует `//# debugId=`
 * в выданные чанки и карты (`stampEmittedFiles`); `deleteSourcemapsAfterUpload: false` оставляет карты на диске — их читает
 * загрузчик. Имя релиза без SENTRY_RELEASE плагин берёт сам (git и env CI) — так же, как загрузчик в своём процессе.
 */
export function deferredPluginOptions({ org, project, release }: UploadIdentity): SentryVitePluginOptions {
  return {
    org,
    project,
    authToken: process.env.SENTRY_AUTH_TOKEN,
    silent: true,
    telemetry: false,
    sourcemaps: { upload: false, deleteSourcemapsAfterUpload: false },
    release: {
      ...(release ? { name: release } : {}),
      create: false,
      finalize: false,
      setCommits: false,
      deploy: false,
    },
  }
}

/* Абсолютный путь манифеста из env; пусто или не задано — режим выключен. */
export function deferredUploadFile(env: Record<string, string | undefined> = process.env): string | undefined {
  const raw = env[DEFERRED_UPLOAD_ENV]?.trim()
  return raw ? resolvePath(raw) : undefined
}

export function buildUploadManifest(
  { org, project, release }: UploadIdentity,
  url: string | undefined,
  dirs: string[],
): UploadManifest {
  const sentryUrl = url?.trim()
  return {
    version: 1,
    org,
    project,
    ...(release ? { release: uploadReleaseOptions(release) } : {}),
    ...(sentryUrl ? { url: sentryUrl } : {}),
    dirs,
  }
}

export interface UploadLogger {
  info(message: string): void
  warn(message: string): void
}

export interface StartDeferredUploadOptions {
  file: string
  manifest: UploadManifest
  /* Абсолютный путь загрузчика (JS, без TS). */
  uploaderFile: string
  /* Рантайм, на котором идёт сборка: загрузчик запускается тем же (Bun или Node). */
  runtime?: string
  spawnProcess?: typeof spawn
  logger?: UploadLogger
}

/*
 * Запуск загрузчика. Отдельная сессия (`detached`) и `unref`: сборка может закончиться раньше; stdout и stderr — в файл, а не
 * наследуются: шаг CI ждёт закрытия трубы, пока её держит фоновый процесс. Текущий каталог и env наследуются —
 * от них зависят имена `sources` в картах (`path.relative(cwd, …)`), токен и SENTRY_RELEASE.
 */
export function startDeferredUpload(options: StartDeferredUploadOptions): void {
  const { file, manifest, uploaderFile, runtime = process.execPath, spawnProcess = spawn } = options
  const logger = options.logger ?? useLogger('sentry')
  const logFile = `${file}.log`
  const exitFile = `${file}.exit`

  /* Загрузчик не стартовал: об этом должен узнать тот, кто ждёт `.exit`, а не только читатель журнала сборки. */
  function recordFailure(error: unknown): void {
    const reason = error instanceof Error ? error.message : String(error)
    try {
      writeFileSync(exitFile, '1\n')
      appendFileSync(logFile, `[nuxt-sentry] загрузчик не запущен: ${reason}\n`)
    } catch {
      /* Каталог манифеста недоступен — остаётся предупреждение ниже. */
    }
    logger.warn(`загрузка sourcemap'ов в Sentry не запущена: ${reason}`)
  }

  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`)

  let logFd: number | undefined
  try {
    logFd = openSync(logFile, 'a')
    const child = spawnProcess('/bin/sh', ['-c', WRAPPER, runtime, uploaderFile, file], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
    })
    child.once('error', recordFailure)
    /* Запуск не удался (нет /bin/sh и т.п.): pid не выдан, причину принесёт событие 'error' на следующем тике. */
    if (child.pid === undefined) {
      return
    }
    child.unref()
    writeFileSync(`${file}.pid`, `${String(child.pid)}\n`)
    logger.info(`загрузка sourcemap'ов в Sentry ушла в фон: pid ${String(child.pid)}, журнал ${logFile}`)
  } catch (error) {
    recordFailure(error)
  } finally {
    if (logFd !== undefined) {
      closeSync(logFd)
    }
  }
}

export interface DeferredUploadPluginOptions extends UploadIdentity {
  file: string
  uploaderFile: string
  /* SENTRY_URL сборки: для самохостед Sentry; в манифест, чтобы ручной перезапуск загрузчика шёл туда же. */
  url?: string
}

/*
 * Vite-плагин, запускающий загрузчик, когда клиентская сборка записана. `applyToEnvironment` оставляет его только клиентскому
 * окружению Vite (серверный бандл Nuxt — окружение `ssr`, его каталог загрузке не нужен), `writeBundle` с `order: 'post'`
 * срабатывает после записи всех файлов. Раз за сборку: несколько выходов (`output: []`) не плодят загрузчики.
 */
export function deferredUploadVitePlugin(
  options: DeferredUploadPluginOptions,
  start: (startOptions: StartDeferredUploadOptions) => void = startDeferredUpload,
) {
  let started = false
  return {
    name: '@mttzzz/nuxt-sentry:deferred-upload',
    apply: 'build' as const,
    applyToEnvironment(environment: { name: string }): boolean {
      return environment.name === 'client'
    },
    writeBundle: {
      order: 'post' as const,
      handler(outputOptions: { dir?: string }): void {
        if (started || !outputOptions.dir) {
          return
        }
        started = true
        try {
          start({
            file: options.file,
            uploaderFile: options.uploaderFile,
            manifest: buildUploadManifest(options, options.url, [resolvePath(outputOptions.dir)]),
          })
        } catch (error) {
          useLogger('sentry').warn(
            `загрузка sourcemap'ов в Sentry не запущена: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      },
    },
  }
}

/*
 * Загрузчику нужны карты на диске, а браузеру — нет: чанки без комментария `sourceMappingURL`. Карта `visible`
 * (`sourcemap.client: true`) переключается в `hidden`, как это делает плагин при загрузке внутри сборки. `false` не трогаем:
 * загрузчик ничего не найдёт и закончит кодом 1. Nuxt берёт `vite.build.sourcemap` раньше `sourcemap.client`, поэтому
 * `true` там тоже сводится к `hidden`.
 */
export function hideClientSourcemaps({ options }: Pick<Nuxt, 'options'>): void {
  if (options.sourcemap.client === true || options.sourcemap.client === undefined) {
    options.sourcemap.client = 'hidden'
  }
  if (options.vite.build?.sourcemap === true) {
    options.vite.build.sourcemap = 'hidden'
  }
}

/* Файлы прошлой сборки с тем же путём: ждущий `.exit` принял бы чужой код за код этой сборки. */
export function forgetPreviousUpload(file: string): void {
  for (const suffix of ['.exit', '.pid']) {
    rmSync(`${file}${suffix}`, { force: true })
  }
}

export interface DeferredUploadSetup extends DeferredUploadPluginOptions {
  nuxt: Nuxt
}

/*
 * Всё, что режим добавляет к сборке: опции Vite, плагины и чистку карт в образе. Возвращает плагины для `vite.plugins`.
 * Карты попадают в `.output/public`, потому что Nitro копирует `<buildDir>/dist/client` целиком. Основной проход —
 * `nitro:build:public-assets`: Nuxt зовёт этот хук сразу после копирования, внутри хука `build:config` сборки Nitro 3, то
 * есть до того, как сборщик составит список публичных файлов сервера (`#nitro/virtual/public-assets-data`). Позже нельзя:
 * карты попали бы в этот список мёртвыми записями серверного бандла (запрос такой карты отвечает 404, но список врёт и
 * распухает). Контрольный проход — хук `compiled` после сборки сервера.
 */
export function setupDeferredUpload({ nuxt, ...options }: DeferredUploadSetup) {
  hideClientSourcemaps(nuxt)
  forgetPreviousUpload(options.file)
  nuxt.hook('nitro:build:public-assets', async (nitro) => {
    await stripClientSourcemaps(nitro.options.output.publicDir)
  })
  nuxt.hook('nitro:init', (nitro) => {
    nitro.hooks.hook('compiled', async () => {
      await stripClientSourcemaps(nitro.options.output.publicDir)
    })
  })
  return [...sentryVitePlugin(deferredPluginOptions(options)), deferredUploadVitePlugin(options)]
}
