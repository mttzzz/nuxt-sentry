import * as Sentry from '@sentry/vue'

import { defineNuxtPlugin, useRouter, useRuntimeConfig } from '#app'
// @ts-expect-error virtual module emitted by module.ts via addTemplate + alias
import { additionalIgnorePatterns, disabledRoutes } from '#nuxt-sentry/config'
// @ts-expect-error virtual module: реэкспорт utils/session-replay либо no-op при `sentry.replay: false`
import { loadSessionReplay } from '#nuxt-sentry/replay'

import { createClientBeforeSend, withoutSearchOrHash } from './utils/before-send'
import { listenChunkReloadBlocked } from './utils/chunk-reload-report'
import { buildClientSentryOptions } from './utils/client-init-options'
import { buildIgnoreErrors } from './utils/ignore-errors'
import { createRouteMatcher } from './utils/route-patterns'
import { shouldEnableClientSentry } from './utils/sentry-enabled'

/*
 * Client-side Sentry init (issues-first observability, см.
 * docs/specs/2026-06-18-issues-first-observability-design.md): Vue
 * + captureConsoleIntegration (любой console.warn/error → Issue с полным контекстом). Трассировки нет (browser tracing не
 * подключается, sample rate трейсов не задан): спаны и транзакции в браузере выключены.
 * Опции собирает utils/client-init-options.ts (политика данных — utils/data-collection.ts); Sentry Logs
 * не включены: в коде нет Sentry.logger/consoleLoggingIntegration, а опции enableLogs в 11 больше нет.
 *
 * Session Replay — не в integrations init'а, а после него: `loadSessionReplay` из
 * `#nuxt-sentry/replay` (utils/session-replay.ts: динамический импорт peer `@sentry/replay`,
 * отдельный чанк; при `sentry.replay: false` модуль подставляет no-op, и rrweb в сборке нет).
 * `@sentry/replay` держать в той же версии, что `@sentry/vue`: вторая копия @sentry/core при
 * дрейфе ломает replay молча.
 *
 * `beforeSend` композитный: isNoiseEvent дропает extension/anonymous-recursion шум и инжект
 * браузера — стек на URL документа (текущем или прежнем: переход SPA меняет адрес документа, а кадры
 * инжекта остаются на адресе, где скрипт исполнился) или на скрипте без URL, событие без кадров — по точной
 * сигнатуре инжекта (под catch-all message-based ignoreErrors его не ловит), normalizeConsoleEvent даёт
 * console-событиям читаемый заголовок и culprit вызывающего, normalizeMessageEvent — прямым
 * captureMessage заголовок из текста сообщения, затем stale-deploy-guard
 * (`@mttzzz/nuxt-stale-deploy-guard/sentry`) дропает downstream-TypeError'ы после
 * stale-chunk reload. Эти проекты ставятся вместе. Композицию делает createClientBeforeSend;
 * отчёты guard'а о проглоченных сбоях чанка (тег chunk.reason) обходят этот последний фильтр.
 *
 * После init плагин слушает `app:chunk-reload-blocked` — событие guard'а «сбой чанка проглочен, перезагрузки не будет» —
 * и шлёт Sentry-событие, по одному на reason (chunk-reload-report.ts); у `not-stale` (чанк не грузится при актуальном
 * билде, вкладка жива) вместо события — breadcrumb: issue он не заводит и уезжает с настоящими событиями вкладки.
 * Исход `unsupported-browser` (браузер без import maps) сюда не доходит: приложение там не
 * стартует — его шлёт ранний inline-beacon из <head> (early-beacon.ts). Исход `retry-failed`
 * (страница не загрузилась и после перезагрузки, guard ≥ 0.6.0) reporter игнорирует: Nuxt стартует
 * первую навигацию раньше этого плагина, SDK к событию может быть не поднят, поэтому его тоже шлёт
 * только ранний beacon — при поднятом SDK второй отправитель дал бы дубль. Событие watchdog'а
 * (`app:load-timeout`, guard ≥ 0.7.0) плагин не слушает вовсе — его шлёт только ранний beacon.
 *
 * Документ, открытый на пути из `client.disabledRoutes` (публичные страницы, окружение которых не починить), плагин
 * пропускает целиком: `return` до всего остального — ни Sentry.init, ни импорта фильтра guard'а, ни replay, ни
 * слушателя `app:chunk-reload-blocked`, ни хуков `app:error` / `vue:error`. Решение одно на ДОКУМЕНТ, по
 * `location.pathname` на момент старта плагина; переход внутри SPA его не меняет. Тот же список, по тем же правилам
 * (route-patterns.ts), применяет ранний beacon (early-beacon.ts). Серверный Sentry не затрагивается.
 */

export default defineNuxtPlugin(async (nuxtApp) => {
  /* Документ на отключённом маршруте: ничего не поднимаем, даже импорт guard'а ниже (см. шапку файла). */
  if (createRouteMatcher(disabledRoutes as string[])(globalThis.location.pathname)) {
    return
  }

  /*
   * Адреса, которые носил документ (без query/hash), — для фильтра инжекта браузера (before-send.ts, isNoiseFrame):
   * WebKit приписывает кадры инжектированного скрипта адресу документа на момент исполнения скрипта, а переход SPA
   * этот адрес меняет. Первый — адрес на старте плагина (первая навигация роутера идёт позже, в `app:created`),
   * дальше — адрес после каждого перехода роутера. Набор растёт на число разных путей, открытых в этом документе.
   */
  const documentUrls = new Set([withoutSearchOrHash(globalThis.location.href)])
  useRouter().afterEach(() => {
    documentUrls.add(withoutSearchOrHash(globalThis.location.href))
  })

  // Динамический импорт чтобы peer (stale-deploy-guard) не превращался в hard-dep на этапе compile.
  const { createSentryStaleChunkFilter } = await import('@mttzzz/nuxt-stale-deploy-guard/sentry')

  const config = useRuntimeConfig().public.sentry!
  const extraIgnore = additionalIgnorePatterns as (string | RegExp)[]
  const staleChunkFilter = createSentryStaleChunkFilter()

  /* V8 (Chrome/Edge) режет стек на 10 кадрах; обвязка captureConsole + логгер — почти столько же, и вызывающий
   * console.warn/error в issue не попадал. С 0.17.0 логгер модуля снимает свой стек сам (utils/logger-report.ts), и
   * событие группируется по этому стеку (fingerprint не задан): глубина нужна и ему, и чужому console. Firefox/Safari
   * свойство игнорируют — присваивание безвредно. Подробнее: instrument.server.ts. */
  Error.stackTraceLimit = 50

  Sentry.init(
    buildClientSentryOptions({
      app: nuxtApp.vueApp,
      dsn: config.dsn,
      release: config.release,
      tunnel: config.tunnelEndpoint,
      enabled: shouldEnableClientSentry({
        // oxlint-disable-next-line typescript/no-unsafe-assignment -- import.meta.env is virtual module, typed as error but safe at runtime
        isProd: import.meta.env.PROD,
        hostname: globalThis.location.hostname,
        excludeLocalhost: config.excludeLocalhostInProd,
      }),
      replaysSessionSampleRate: config.replaysSessionSampleRate,
      replaysOnErrorSampleRate: config.replaysOnErrorSampleRate ?? 1,
      ignoreErrors: buildIgnoreErrors(extraIgnore),
      beforeSend: createClientBeforeSend(staleChunkFilter, documentUrls),
    }),
  )

  void (loadSessionReplay as () => Promise<void>)()

  /*
   * Watchdog'а ('app:load-timeout') SDK-путь не слушает: приложение к этому моменту не смонтировалось, значит
   * клиентский SDK не поднят — отчёт уходит только ранним beacon'ом (early-beacon.ts). Слушать его здесь
   * означало бы второй отчёт при поднятом SDK.
   *
   * В reporter уходят два делегата, а не сам модуль Sentry: пространство имён, ушедшее в значение, не даёт бандлеру
   * убрать неиспользуемые экспорты @sentry/vue — entry потяжелел бы на весь пакет, а обращение по имени оставляет
   * tree-shaking как был.
   */
  listenChunkReloadBlocked({
    captureEvent: (event) => {
      Sentry.captureEvent(event)
    },
    addBreadcrumb: (breadcrumb) => {
      Sentry.addBreadcrumb(breadcrumb)
    },
  })

  // Перехват Nuxt/Vue ошибок — captureException sync.
  // oxlint-disable-next-line promise/prefer-await-to-callbacks -- Nuxt hook API requires callback, not awaitable
  nuxtApp.hook('app:error', (error) => {
    Sentry.captureException(error)
  })
  // oxlint-disable-next-line promise/prefer-await-to-callbacks -- Nuxt hook API requires callback, not awaitable
  nuxtApp.hook('vue:error', (error) => {
    Sentry.captureException(error)
  })
})
