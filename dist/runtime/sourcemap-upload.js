// @ts-check
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/*
 * Загрузчик карт в Sentry: отдельный процесс после клиентской сборки (SENTRY_DEFERRED_UPLOAD_FILE, src/sourcemap-plugin.ts).
 * Обычный JS без TS и без зависимостей от Nuxt: его запускают Bun и Node ≥ 22 прямо из `dist/` (bin `nuxt-sentry-upload`,
 * точка входа — sourcemap-upload-cli.js). Здесь — вся логика, чтобы её можно было проверить без запуска процесса.
 *
 * Делает ровно то, что при обычной сборке делал плагин `@sentry/vite-plugin` в `writeBundle`: release → set-commits →
 * finalize → deploy (`createRelease`), затем артефакт-бандл с debug-id (`uploadSourcemaps`) — через тот же менеджер
 * `@sentry/bundler-plugins`, что и у плагина.
 *
 * Отличие одно: `setCommits.shouldNotThrowOnFailure` включён. Сбой `set-commits` (в организации нет интеграции репозитория,
 * неглубокий клон сборки не даёт найти коммиты) при обычной загрузке обрывает release до finalize и deploy; здесь он не
 * бросается и на код выхода не влияет, а в журнал уходит одна строка. Коммиты релизу проставляет шаг finalize деплоя.
 *
 * Коды выхода: 0 — карты загружены; 1 — ошибка загрузки или нечего загружать; 2 — неверный вызов (нет манифеста, он
 * нечитаем, нет SENTRY_AUTH_TOKEN). Токен берётся только из окружения, в манифесте его нет.
 */

export const EXIT_UPLOADED = 0
export const EXIT_FAILED = 1
export const EXIT_USAGE = 2

const LOG_PREFIX = '[nuxt-sentry upload]'
const USAGE = 'использование: nuxt-sentry-upload <манифест.json> (SENTRY_AUTH_TOKEN — в окружении)'

/* Те же шаблоны, что у `writeBundle` плагина: js/mjs/cjs и их карты в каталоге вывода. */
const ARTIFACT_PATTERNS = ['/**/*.js', '/**/*.mjs', '/**/*.cjs', '/**/*.js.map', '/**/*.mjs.map', '/**/*.cjs.map'].map(
  (pattern) => `${pattern}?(\\?*)?(#*)`,
)

/**
 * @typedef {object} UploadManifest
 * @property {1} version
 * @property {string} org
 * @property {string} project
 * @property {{ name: string, setCommits?: object | false }} [release] те же опции, что при обычной загрузке плагином (имя, setCommits, deploy)
 * @property {string} [url] SENTRY_URL сборки (самохостед Sentry)
 * @property {string[]} dirs абсолютные пути каталогов клиентской сборки
 */

/**
 * @typedef {object} BuildPluginManager
 * @property {() => Promise<void>} createRelease
 * @property {(paths: string[]) => Promise<{ uploaded: boolean, uploadedSourceMapPaths: string[] }>} uploadSourcemaps
 * @property {{ debug: (message: string, ...params: unknown[]) => void }} [logger] логгер менеджера: тот же объект, которым пишут его внутренности
 */

/**
 * @typedef {object} BuildPluginCore
 * @property {(options: object, meta: { buildTool: string, loggerPrefix: string }) => BuildPluginManager} createSentryBuildPluginManager
 * @property {(patterns: string[], options: { root: string }) => Promise<string[]>} globFiles
 */

export class UsageError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message)
    this.name = 'UsageError'
  }
}

/** @param {unknown} error */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** @param {unknown} field */
function isText(field) {
  return typeof field === 'string' && field.length > 0
}

/**
 * @param {unknown} manifest
 * @param {string} path
 * @returns {asserts manifest is UploadManifest}
 */
function assertManifest(manifest, path) {
  const { version, org, project, dirs, url, release } = /** @type {Record<string, unknown>} */ (manifest ?? {})
  const valid =
    typeof manifest === 'object' &&
    version === 1 &&
    isText(org) &&
    isText(project) &&
    Array.isArray(dirs) &&
    dirs.length > 0 &&
    dirs.every((dir) => isText(dir)) &&
    (url === undefined || isText(url)) &&
    (release === undefined ||
      (typeof release === 'object' && release !== null && 'name' in release && isText(release.name)))
  if (!valid) {
    throw new UsageError(
      `манифест ${path} не той формы: ожидается version 1, org, project, dirs (непустой список путей)`,
    )
  }
}

/**
 * @param {string} path
 * @returns {Promise<UploadManifest>}
 */
export async function readManifest(path) {
  let raw
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    throw new UsageError(`манифест ${path} не прочитать: ${messageOf(error)}`)
  }
  /** @type {unknown} */
  let manifest
  try {
    manifest = JSON.parse(raw)
  } catch (error) {
    throw new UsageError(`манифест ${path} — не JSON: ${messageOf(error)}`)
  }
  assertManifest(manifest, path)
  return manifest
}

/*
 * `@sentry/bundler-plugins` — зависимость `@sentry/vite-plugin`, а не этого пакета: берём ту самую копию, которой пользовалась
 * сборка. Сначала `@sentry/vite-plugin` ищется от этого файла (как его ищет module.mjs), затем `@sentry/bundler-plugins` — от
 * найденного пакета. ESM-вход берётся из `exports['./core']` его package.json: так грузится тот же код, что исполняет плагин
 * в Vite, а не CJS-копия.
 */
/** @returns {Promise<BuildPluginCore>} */
export async function loadBuildPluginCore() {
  const vitePluginJson = createRequire(import.meta.url).resolve('@sentry/vite-plugin/package.json')
  const bundlerPluginsJson = createRequire(vitePluginJson).resolve('@sentry/bundler-plugins/package.json')
  const { exports } = /** @type {{ exports?: Record<string, { import?: unknown }> }} */ (
    JSON.parse(await readFile(bundlerPluginsJson, 'utf8'))
  )
  const entry = exports?.['./core']?.import
  if (typeof entry !== 'string') {
    throw new TypeError(`в ${bundlerPluginsJson} нет exports['./core'].import`)
  }
  return /** @type {Promise<BuildPluginCore>} */ (
    import(pathToFileURL(resolve(dirname(bundlerPluginsJson), entry)).href)
  )
}

/**
 * @param {BuildPluginCore['globFiles']} globFiles
 * @param {string[]} dirs
 * @returns {Promise<string[]>}
 */
export async function collectArtifacts(globFiles, dirs) {
  const found = await Promise.all(dirs.map(async (root) => globFiles(ARTIFACT_PATTERNS, { root })))
  return found.flat()
}

/** @param {string} line */
function writeStdout(line) {
  process.stdout.write(`${line}\n`)
}

/** @param {string} line */
function writeStderr(line) {
  process.stderr.write(`${line}\n`)
}

/* Сообщение плагина о сбое set-commits: `logger.debug` в `createRelease` пакета `@sentry/bundler-plugins`. */
const SET_COMMITS_FAILED = /setting commits/iu

/**
 * Опции release для менеджера: те, что в манифесте (их же плагин получает при обычной сборке), плюс
 * `setCommits.shouldNotThrowOnFailure`. С ним сбой set-commits не доходит до `errorHandler` и не обрывает release до
 * finalize и deploy, а код выхода от него не зависит. Без `setCommits` плагин сам ставит тот же флаг, а
 * `setCommits: false` отключает шаг вовсе, поэтому такие release остаются как есть.
 * @param {UploadManifest['release']} release
 * @returns {UploadManifest['release']}
 */
function managerRelease(release) {
  if (!release || typeof release.setCommits !== 'object') {
    return release
  }
  return { ...release, setCommits: { ...release.setCommits, shouldNotThrowOnFailure: true } }
}

/** @param {string} text */
function oneLine(text) {
  return text.replaceAll(/\s+/gu, ' ').trim()
}

/**
 * @param {object} io
 * @param {string[]} io.argv аргументы после имени программы: путь манифеста
 * @param {Record<string, string | undefined>} io.env окружение: SENTRY_AUTH_TOKEN, SENTRY_CLI_NO_TELEMETRY
 * @param {() => Promise<BuildPluginCore>} [io.loadCore]
 * @param {(line: string) => void} [io.log]
 * @param {(line: string) => void} [io.logError]
 * @param {() => number} [io.now]
 * @returns {Promise<number>} код выхода
 */
export async function runUpload({
  argv,
  env,
  loadCore = loadBuildPluginCore,
  log = writeStdout,
  logError = writeStderr,
  now = Date.now,
}) {
  const startedAt = now()
  function seconds() {
    return ((now() - startedAt) / 1000).toFixed(1)
  }

  /** @type {UploadManifest} */
  let manifest
  try {
    if (!argv[0]) {
      throw new UsageError(USAGE)
    }
    manifest = await readManifest(resolve(argv[0]))
    if (!env.SENTRY_AUTH_TOKEN) {
      throw new UsageError('нет SENTRY_AUTH_TOKEN в окружении')
    }
  } catch (error) {
    logError(`${LOG_PREFIX} ${messageOf(error)}`)
    return EXIT_USAGE
  }
  /* CLI, который исполняет плагин внутри процесса, шлёт СВОЮ телеметрию; явное значение (в том числе '0') не трогаем. */
  env.SENTRY_CLI_NO_TELEMETRY ??= '1'

  /** @type {Error[]} */
  const errors = []
  try {
    const core = await loadCore()
    const manager = core.createSentryBuildPluginManager(
      {
        org: manifest.org,
        project: manifest.project,
        authToken: env.SENTRY_AUTH_TOKEN,
        url: manifest.url,
        telemetry: false,
        silent: false,
        release: managerRelease(manifest.release),
        /* С обработчиком плагин сам ошибки не печатает и не бросает: фиксируем их здесь, итог — в коде выхода. */
        errorHandler: (/** @type {Error} */ error) => {
          errors.push(error)
          logError(`${LOG_PREFIX} ошибка: ${error.message}`)
        },
      },
      { buildTool: 'vite', loggerPrefix: LOG_PREFIX },
    )
    log(
      `${LOG_PREFIX} старт: ${manifest.org}/${manifest.project}, релиз ${manifest.release?.name ?? 'определит плагин'}, каталогов ${manifest.dirs.length}`,
    )

    /*
     * С `shouldNotThrowOnFailure` плагин не отдаёт сбой set-commits `errorHandler`, а пишет его логгером уровнем debug,
     * который при `debug: false` не виден нигде. Ловим сообщение у логгера менеджера (того же объекта, которым
     * пользуются его внутренности) и пишем в журнал сами, одной строкой.
     */
    /** @type {unknown[]} */
    const setCommitsFailures = []
    const { logger } = manager
    if (logger) {
      const debug = logger.debug.bind(logger)
      logger.debug = (message, ...params) => {
        if (SET_COMMITS_FAILED.test(message)) {
          setCommitsFailures.push(params[0] ?? message)
        }
        debug(message, ...params)
      }
    }

    await manager.createRelease()
    if (setCommitsFailures.length > 0) {
      log(
        `${LOG_PREFIX} set-commits не прошёл, на загрузку карт это не влияет: ${oneLine(messageOf(setCommitsFailures[0]))}`,
      )
    }
    const files = await collectArtifacts(core.globFiles, manifest.dirs)
    const { uploaded, uploadedSourceMapPaths } = await manager.uploadSourcemaps(files)

    if (errors.length === 0 && uploaded) {
      log(
        `${LOG_PREFIX} готово за ${seconds()} с: файлов в сборке ${files.length}, карт загружено ${uploadedSourceMapPaths.length}`,
      )
      return EXIT_UPLOADED
    }
    const reasons = [
      errors.length > 0 ? `ошибок: ${errors.length}` : '',
      uploaded ? '' : 'карты не загружены (нет карт — включён ли sourcemap.client?)',
    ].filter(Boolean)
    logError(`${LOG_PREFIX} не удалось за ${seconds()} с, файлов в сборке ${files.length}: ${reasons.join('; ')}`)
    return EXIT_FAILED
  } catch (error) {
    logError(`${LOG_PREFIX} сбой за ${seconds()} с: ${messageOf(error)}`)
    return EXIT_FAILED
  }
}
