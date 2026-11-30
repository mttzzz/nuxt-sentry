import {
  addNitroPlugin,
  addPlugin,
  addServerHandler,
  addServerImports,
  addTemplate,
  createResolver,
  defineNuxtModule,
  getNitroVersion,
} from '@nuxt/kit'
import { sentryVitePlugin } from '@sentry/vite-plugin'
import { defu } from 'defu'

import { version } from '../package.json'
import { buildReplayTemplate, buildVirtualReexport, resolveSourcePath, serializeBuildLiteral } from './build-helpers'
import type { ModuleOptions, PublicRuntimeSentryConfig, ResolvedModuleOptions } from './runtime/types'
import { EARLY_BEACON_HEAD_KEY, buildEarlyBeaconScript } from './runtime/utils/early-beacon'
import { createRouteMatcher } from './runtime/utils/route-patterns'
import { buildTunnelIngestUrl } from './runtime/utils/tunnel-ingest-url'
import { setupServerBuild } from './server-build'

export type { ModuleOptions } from './runtime/types'

const DEFAULTS = {
  org: 'pushka-biz',
  tunnelEndpoint: '/api/sentry-tunnel',
  tracesSampleRate: 0.1,
  queueTracesSampleRate: 0.1,
  replay: true,
  replaysSessionSampleRate: 0.1,
  replaysOnErrorSampleRate: 0.1,
  tracePropagationTargets: [/^\/api\//u] as (string | RegExp)[],
  additionalIgnorePatterns: [] as (string | RegExp)[],
  ignoredRoutes: ['/api/sentry-tunnel', '/_nuxt', '/api/ws', '/api/health', '/__nuxt_error'],
  excludeLocalhostInProd: true,
  clientDisabledRoutes: [] as string[],
}

export default defineNuxtModule<ModuleOptions>({
  meta: {
    name: '@mttzzz/nuxt-sentry',
    configKey: 'sentry',
    /*
     * Nuxt ≥ 4.7 и Nitro 3: серверный код модуля — плагины Nitro 3 (`nitro3`) и обработчик на `nuxt/server`. Модуль 1.x не
     * содержит ветки под Nitro 2 (nitropack); проекты на Nitro 2 остаются на 0.x. `server: 'nitro3'` — декларация для слоя
     * совместимости Nuxt (nitroLegacy): код модуля написан под Nitro 3 и обёртки h3 v1 ему не нужны.
     */
    compatibility: { nuxt: '>=4.7.0', server: 'nitro3' },
  },
  defaults: {} as ModuleOptions,
  setup(opts, nuxt) {
    const resolver = createResolver(import.meta.url)

    /*
     * Проект выбирает Nitro по package.json: `nitro` в dependencies — Nitro 3, `nitropack` — Nitro 2 (оба — Nitro 3).
     * `meta.compatibility` при несовпадении лишь отключает модуль с предупреждением, и сервер остался бы без Sentry молча,
     * поэтому проверка своя и бросает: громко и на первой же сборке.
     */
    if (getNitroVersion(nuxt) !== 3) {
      throw new Error(
        '[nuxt-sentry] модуль 1.x работает только на Nitro 3: добавьте `nitro` в dependencies проекта (Nuxt ≥ 4.7 выберет Nitro 3 по package.json). ' +
          'Проекту на Nitro 2 (nitropack) нужен @mttzzz/nuxt-sentry 0.x.',
      )
    }

    /*
     * Server auto-import: instrumentPostgresJs — portable обёртка для postgres-js sql-инстанса.
     * Используется в `server/db/client.ts` консьюмера для оборачивания singleton-клиента
     * перед drizzle. См. подробности в runtime/utils/instrument-postgres-js.ts.
     *
     * Регистрируем ДО `_prepare`-гейта, иначе при `nuxi prepare` на стороне консьюмера
     * (т.е. при typegen) auto-import не попадает в .nuxt/types — и TS не видит символ.
     */
    addServerImports([
      {
        name: 'instrumentPostgresJs',
        from: resolver.resolve('./runtime/utils/instrument-postgres-js'),
      },
      {
        name: 'createLogger',
        from: resolver.resolve('./runtime/utils/logger'),
      },
      {
        name: 'createLoggerWithSink',
        from: resolver.resolve('./runtime/utils/logger'),
      },
      {
        name: 'withCronMonitor',
        from: resolver.resolve('./runtime/utils/sentry-cron'),
      },
      {
        name: 'defineSentryTask',
        from: resolver.resolve('./runtime/utils/define-sentry-task'),
      },
    ])

    /*
     * `nuxt-module-build prepare` подгружает модуль без user-options, чтобы
     * сгенерить тайпинги. В этом режиме validation срабатывать не должна —
     * иначе prepare крашится. На реальный build/dev/test консьюмера всегда
     * приходят options через nuxt.config.ts → `sentry: {...}`.
     */
    // oxlint-disable-next-line no-underscore-dangle -- Nuxt internal _prepare flag (set by nuxt-module-build prepare)
    if (nuxt.options._prepare) {
      return
    }
    if (!opts.dsn) {
      throw new Error('[nuxt-sentry] `sentry.dsn` is required.')
    }
    if (!opts.project) {
      throw new Error('[nuxt-sentry] `sentry.project` is required.')
    }
    if (!opts.cachePrefix) {
      throw new Error('[nuxt-sentry] `sentry.cachePrefix` is required.')
    }

    const resolved: ResolvedModuleOptions = {
      dsn: opts.dsn,
      project: opts.project,
      cachePrefix: opts.cachePrefix,
      org: opts.org ?? DEFAULTS.org,
      tunnelEndpoint: opts.tunnelEndpoint ?? DEFAULTS.tunnelEndpoint,
      tracesSampleRate: opts.tracesSampleRate ?? DEFAULTS.tracesSampleRate,
      queueTracesSampleRate: opts.queueTracesSampleRate ?? DEFAULTS.queueTracesSampleRate,
      replay: opts.replay ?? DEFAULTS.replay,
      replaysSessionSampleRate: opts.replaysSessionSampleRate ?? DEFAULTS.replaysSessionSampleRate,
      replaysOnErrorSampleRate: opts.replaysOnErrorSampleRate ?? DEFAULTS.replaysOnErrorSampleRate,
      tracePropagationTargets: opts.tracePropagationTargets ?? DEFAULTS.tracePropagationTargets,
      additionalIgnorePatterns: opts.additionalIgnorePatterns ?? DEFAULTS.additionalIgnorePatterns,
      ignoredRoutes: opts.ignoredRoutes ?? DEFAULTS.ignoredRoutes,
      excludeLocalhostInProd: opts.excludeLocalhostInProd ?? DEFAULTS.excludeLocalhostInProd,
      client: { disabledRoutes: opts.client?.disabledRoutes ?? DEFAULTS.clientDisabledRoutes },
    }

    /*
     * Паттерны client.disabledRoutes разбираются сразу и в любом режиме: в dev скрипта beacon нет, и опечатка
     * (`*` внутри сегмента, `**` не в конце) иначе всплыла бы только в браузере — при старте клиентского плагина.
     * Матчер здесь не нужен, нужна ошибка разбора: она падает на setup, как и обязательные опции выше.
     */
    createRouteMatcher(resolved.client.disabledRoutes)

    const tunnelIngestUrl = buildTunnelIngestUrl(resolved.dsn)

    /*
     * Release name. Читается build-time из env (CI инжектит SENTRY_RELEASE=<commit-sha>
     * через Docker build-arg). Если не задан или пустой — release-фичи (sourcemap
     * upload, setCommits, deploy) выключены, events идут без release-тега.
     */
    const releaseRaw = process.env.SENTRY_RELEASE?.trim()
    const release = releaseRaw && releaseRaw.length > 0 ? releaseRaw : undefined

    /* Серверный init вшивается только в production-сборку (src/server-build.ts); плагин capture-errors сверяет этим флагом, что он выполнился. */
    const instrumentServer = process.env.NODE_ENV === 'production'

    /* RuntimeConfig.public.sentry — сериализуемая часть (без RegExp). */
    const publicConfig: PublicRuntimeSentryConfig = {
      dsn: resolved.dsn,
      project: resolved.project,
      cachePrefix: resolved.cachePrefix,
      org: resolved.org,
      tunnelEndpoint: resolved.tunnelEndpoint,
      tracesSampleRate: resolved.tracesSampleRate,
      queueTracesSampleRate: resolved.queueTracesSampleRate,
      replaysSessionSampleRate: resolved.replaysSessionSampleRate,
      replaysOnErrorSampleRate: resolved.replaysOnErrorSampleRate,
      ignoredRoutes: resolved.ignoredRoutes,
      excludeLocalhostInProd: resolved.excludeLocalhostInProd,
      release,
    }
    nuxt.options.runtimeConfig.public.sentry = defu(
      nuxt.options.runtimeConfig.public.sentry as object | undefined,
      publicConfig,
    ) as PublicRuntimeSentryConfig

    /*
     * Build-time значения (DSN, cachePrefix, tunnelIngestUrl, tracePropagationTargets с RegExp'ами,
     * additionalIgnorePatterns, disabledRoutes) пишем в виртуальный модуль через `addTemplate`. Vite `define` /
     * Nitro `replace` не поддерживают array-literals (и тем более RegExp), а runtimeConfig
     * не сериализует RegExp. Темплейт компилится в `.nuxt/nuxt-sentry-build-config.mjs`,
     * импортируется как `#build/nuxt-sentry-build-config` из server и client рантаймов.
     */
    const buildConfigTpl = addTemplate({
      filename: 'nuxt-sentry-build-config.mjs',
      write: true,
      getContents: () =>
        [
          `export const dsn = ${serializeBuildLiteral(resolved.dsn)}`,
          `export const project = ${serializeBuildLiteral(resolved.project)}`,
          `export const cachePrefix = ${serializeBuildLiteral(resolved.cachePrefix)}`,
          `export const tunnelIngestUrl = ${serializeBuildLiteral(tunnelIngestUrl)}`,
          `export const tracesSampleRate = ${serializeBuildLiteral(resolved.tracesSampleRate)}`,
          `export const ignoredRoutes = ${serializeBuildLiteral(resolved.ignoredRoutes)}`,
          `export const tracePropagationTargets = ${serializeBuildLiteral(resolved.tracePropagationTargets)}`,
          `export const additionalIgnorePatterns = ${serializeBuildLiteral(resolved.additionalIgnorePatterns)}`,
          `export const disabledRoutes = ${serializeBuildLiteral(resolved.client.disabledRoutes)}`,
          `export const queueTracesSampleRate = ${serializeBuildLiteral(resolved.queueTracesSampleRate)}`,
          `export const release = ${serializeBuildLiteral(release)}`,
          `export const instrumentInjected = ${serializeBuildLiteral(instrumentServer)}`,
          '',
        ].join('\n'),
    })

    /*
     * Резолвим path-based опции заранее: проверяем, что файл существует, и
     * подставляем абсолютный путь в virtual template. Иначе ошибка вылезет
     * только в Docker build / CI с невнятным "ENOENT: no such file or directory".
     *
     * Hint в ошибке: типичная путаница в Nuxt 4 — `~/` указывает на `app/`,
     * а не на корень. Server-side файлы лежат в `server/`, поэтому надо `~~/`.
     */
    function resolvePathOptionOrThrow(optionName: string, userPath: string | undefined): string | null {
      if (!userPath) {
        return null
      }
      const resolvedAbs = resolveSourcePath(userPath, nuxt.options.rootDir, nuxt.options.srcDir)
      if (!resolvedAbs) {
        throw new Error(
          `[nuxt-sentry] sentry.${optionName} = ${JSON.stringify(userPath)}: file not found.\n` +
            `Hint: in Nuxt 4 \`~/\` points to \`app/\` (Vue side), \`~~/\` to project root.\n` +
            `Server-side files (e.g. server/utils/error-filter.ts) need \`~~/server/...\`.`,
        )
      }
      return resolvedAbs
    }

    const errorFilterPath = resolvePathOptionOrThrow('errorReportFilter', opts.errorReportFilter)
    const errorEnricherPath = resolvePathOptionOrThrow('errorReportEnricher', opts.errorReportEnricher)

    const errorFilterTpl = addTemplate({
      filename: 'nuxt-sentry-error-filter.mjs',
      write: true,
      getContents: () => buildVirtualReexport(errorFilterPath, '() => true'),
    })

    const errorEnricherTpl = addTemplate({
      filename: 'nuxt-sentry-error-enricher.mjs',
      write: true,
      getContents: () => buildVirtualReexport(errorEnricherPath, '() => ({})'),
    })

    /* `#nuxt-sentry/replay`: при `replay: false` — no-op без `import('@sentry/replay')`, см. replay-template.ts. */
    const replayTpl = addTemplate({
      filename: 'nuxt-sentry-replay.mjs',
      write: true,
      getContents: () => buildReplayTemplate(resolved.replay, resolver.resolve('./runtime/utils/session-replay')),
    })

    /*
     * Регистрируем alias `#nuxt-sentry/config` в `nuxt.options.alias`: Nuxt отдаёт его и клиентской сборке (Vite), и серверной
     * (Nitro 3 получает все aliases Nuxt). Без alias `#build/...` блокируется impound-plugin'ом в server runtime, а просто
     * `~/.nuxt/...` не переживёт стабкомпиляции на стороне консьюмера.
     */
    nuxt.options.alias ??= {}
    nuxt.options.alias['#nuxt-sentry/config'] = buildConfigTpl.dst
    nuxt.options.alias['#nuxt-sentry/error-filter'] = errorFilterTpl.dst
    nuxt.options.alias['#nuxt-sentry/error-enricher'] = errorEnricherTpl.dst
    nuxt.options.alias['#nuxt-sentry/replay'] = replayTpl.dst

    /*
     * Tunnel-route — добавляем в `routeRules: { [tunnelEndpoint]: { cors: true } }` —
     * чтобы стейл-deploy-guard / nginx не перехватывали POST. Подстраховка: cors,
     * чтобы любые клиенты (Cordova/native webview) могли проксировать.
     */
    nuxt.options.routeRules = defu(nuxt.options.routeRules, {
      [resolved.tunnelEndpoint]: { cors: true },
    } as Record<string, unknown>) as typeof nuxt.options.routeRules

    /*
     * Server plugins (порядок важен: capture-errors сначала, чтобы хук был зарегистрирован
     * раньше любого throw из других плагинов). Плагины — Nitro 3: ключ `nitro3`.
     */
    addNitroPlugin({ nitro3: resolver.resolve('./runtime/server/plugin-capture-errors') })
    addNitroPlugin({ nitro3: resolver.resolve('./runtime/server/plugin-user-context') })

    /* Tunnel handler: только `nuxt/server`, ключ `nuxt`. */
    addServerHandler({
      route: resolved.tunnelEndpoint,
      method: 'post',
      handler: { nuxt: resolver.resolve('./runtime/server/tunnel.post') },
    })

    /* Client plugin */
    addPlugin({
      src: resolver.resolve('./runtime/plugin.client'),
      mode: 'client',
    })

    /*
     * Ранний inline-beacon: без SDK шлёт два исхода `app:chunk-reload-blocked` — браузер без import maps
     * (приложение не стартует, клиентский Sentry.init не выполняется) и `retry-failed` (страница не
     * загрузилась и после перезагрузки: Nuxt стартует первую навигацию раньше клиентского плагина, SDK к
     * этому событию может быть не поднят) — и событие watchdog'а `app:load-timeout` (приложение не
     * загрузилось за отведённое время; SDK не поднят по определению). Подробности —
     * runtime/utils/early-beacon.ts. Позиция head — раньше bodyClose-скрипта stale-deploy-guard, который
     * диспатчит `app:chunk-reload-blocked`, и раньше entry: слушатель должен быть зарегистрирован до
     * того, как приложение что-то dispatch'ит. Только в production-сборке: в dev Sentry выключен, а guard
     * экран-заглушку не ставит. DSN/tunnel/release вшиваются при сборке; там же `client.disabledRoutes` — документ на
     * таком пути скрипт не слушает вовсе (тот же список, что у клиентского плагина).
     */
    if (!nuxt.options.dev) {
      nuxt.options.app.head.script ??= []
      nuxt.options.app.head.script.push({
        key: EARLY_BEACON_HEAD_KEY,
        tagPosition: 'head',
        innerHTML: buildEarlyBeaconScript({
          dsn: resolved.dsn,
          tunnelEndpoint: resolved.tunnelEndpoint,
          release,
          excludeLocalhostInProd: resolved.excludeLocalhostInProd,
          disabledRoutes: resolved.client.disabledRoutes,
          version,
        }),
      })
    }

    /*
     * Vite plugin для sourcemap upload в Sentry — только в production-build
     * и при наличии SENTRY_AUTH_TOKEN. Без токена плагин в no-op, но мы лучше
     * не подключаем чтобы лишний раз не шуметь варнингами.
     */
    if (process.env.NODE_ENV === 'production' && process.env.SENTRY_AUTH_TOKEN) {
      /*
       * Плагин 11 исполняет npm-CLI `sentry` внутри своего процесса (release, set-commits, deploy, загрузка карт), и CLI шлёт
       * СВОЮ телеметрию: транзакцию `cli.command` на каждую команду, с тегами sentry.org/sentry.project, на
       * o1.ingest.us.sentry.io. `telemetry: false` плагина гасит только телеметрию самого плагина. Выключатель CLI —
       * переменная окружения, и ставить её надо ДО запуска плагина; явное значение пользователя (в том числе '0') не трогаем.
       */
      process.env.SENTRY_CLI_NO_TELEMETRY ??= '1'
      nuxt.options.vite.plugins ??= []
      const plugins = Array.isArray(nuxt.options.vite.plugins) ? nuxt.options.vite.plugins : [nuxt.options.vite.plugins]
      plugins.push(
        sentryVitePlugin({
          org: resolved.org,
          project: resolved.project,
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
          /*
           * Release создаётся в Sentry только если SENTRY_RELEASE задан в env билда.
           * setCommits.auto → линкует коммиты от prev-release до current (suspect commits).
           * deploy.env=production → метит release как задеплоенный (Releases UI).
           */
          ...(release
            ? {
                release: {
                  name: release,
                  setCommits: { auto: true, ignoreMissing: true },
                  deploy: { env: 'production' },
                },
              }
            : {}),
        }),
      )
      nuxt.options.vite.plugins = plugins
    }

    /* Init Sentry в основной сервер Nitro 3 + чистка серверных карт: подробности в server-build.ts. */
    setupServerBuild(nuxt, resolver.resolve('./runtime/instrument.server'))
  },
})

/* Имя и форма — контракт @nuxt/module-builder: из этого экспорта он генерирует шим
   `declare module '@nuxt/schema' { interface PublicRuntimeConfig extends ModulePublicRuntimeConfig {} }`
   в dist/types.d.mts. В stub-режиме (dev:prepare) шим ставится безусловно, и без экспорта
   public.sentry в playground типизировался как `{}`. Аугментация ниже нужна самому модулю
   (plugin.client.ts читает runtimeConfig.public.sentry через 'nuxt/schema'). */
export interface ModulePublicRuntimeConfig {
  sentry?: PublicRuntimeSentryConfig
}

declare module 'nuxt/schema' {
  interface PublicRuntimeConfig {
    sentry?: PublicRuntimeSentryConfig
  }
}
