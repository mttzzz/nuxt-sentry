/*
 * Server Sentry init. Модуль подключает этот файл к сборке Nitro отдельным входом `instrument.server.mjs` (src/server-build.ts):
 * первый импорт главного entry — он, раньше любого application code, и Sentry успевает обернуть Bun.serve и redis. Механизм
 * один для rolldown, rollup и bun: чанк, который до Nitro 3 эмитил Rollup-плагин модуля, bun-сборщик эмитить не умеет.
 *
 * Project-specific значения (DSN, cachePrefix, tracesSampleRate, ignoredRoutes, release) читаются из `#nuxt-sentry/config`
 * (шаблон `.nuxt/nuxt-sentry-build-config.mjs`, листовой модуль без импортов): он общий для обоих входов сборки, цикла и TDZ нет.
 *
 * Сами опции собирает utils/server-init-options.ts (чистая функция: итоговая конфигурация
 * проверяется в тестах настоящим SDK; здесь остаются только чтение конфига и побочные эффекты).
 *
 * DB-инструментация (postgres-js) выполняется НЕ здесь, а ручным вызовом
 * `instrumentPostgresJs(client)` в `server/db/client.ts` консьюмера: Nitro бандлит `postgres`
 * в один файл, и автоматическому патчу модуля там нечего подменять. Подробнее: runtime/utils/instrument-postgres-js.ts.
 */

import * as Sentry from '@sentry/bun'

// @ts-expect-error virtual module emitted by module.ts via addTemplate + alias
import * as buildConfig from '#nuxt-sentry/config'

import { markServerInstrumented } from './utils/instrumented'
import { shouldEnableServerSentry } from './utils/sentry-enabled'
import { buildServerSentryOptions } from './utils/server-init-options'

interface InstrumentBuildConfig {
  dsn: string
  release: string | undefined
  cachePrefix: string
  tracesSampleRate: number
  queueTracesSampleRate: number
  ignoredRoutes: string[]
}

const config = buildConfig as unknown as InstrumentBuildConfig

/* Volatile env read через globalThis — обход constant-folding бандлера.
   `nuxt build` запускается с NODE_ENV=production, и плоский `process.env.NODE_ENV`
   бандлер in-line'ит в литерал "production", потом DCE-вырезает `if (env.nodeEnv !== 'production')`
   из shouldEnableServerSentry, и runtime-флаг NODE_ENV перестаёт работать (build artifact
   проверял только SENTRY_DISABLED). Через globalThis бандлер не может статически резолвить
   → проверка остаётся в runtime. */
function readEnvVolatile(key: string): string | undefined {
  return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[key]
}

/* Синтетический стек console-события (captureConsoleIntegration → new Error()) должен доставать
 * до вызывающего console.warn/error. Дефолт Bun/V8 — 10 кадров, а обвязка captureConsole + логгер
 * занимала ровно 10, когда @sentry/core идёт внешним пакетом: у всех logger.error приложения был
 * одинаковый стек из одной обвязки, и Sentry сливал их в один issue (ai.pushka.biz AI-PUSHKA-BIZ-5J).
 * С 0.17.0 логгер модуля снимает свой стек сам (utils/logger-report.ts), кадры логгера в нём срезаны, но стек
 * остаётся ключом группировки (fingerprint у captureMessage не задан), так что глубина нужна и ему, и чужому
 * console.warn/error. 50 кадров — с запасом на async_hooks и вложенные обёртки. */
Error.stackTraceLimit = 50

Sentry.init(
  buildServerSentryOptions({
    dsn: config.dsn,
    release: config.release,
    enabled: shouldEnableServerSentry({
      nodeEnv: readEnvVolatile('NODE_ENV'),
      sentryDisabled: readEnvVolatile('SENTRY_DISABLED'),
    }),
    cachePrefix: config.cachePrefix,
    tracesSampleRate: config.tracesSampleRate,
    queueTracesSampleRate: config.queueTracesSampleRate,
    ignoredRoutes: config.ignoredRoutes,
  }),
)

markServerInstrumented()
