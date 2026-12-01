import * as Sentry from '@sentry/vue'

import { DATA_COLLECTION } from './data-collection'

type ClientInitOptions = NonNullable<Parameters<typeof Sentry.init>[0]>

/*
 * Опции клиентского `Sentry.init` — отдельной чистой функцией, как серверные (server-init-options.ts):
 * итоговая конфигурация поднимается в тесте настоящим SDK, без плагина Nuxt и виртуальных модулей.
 *
 * Sentry 11 против 10.x на клиенте:
 *   - `sendDefaultPii` и `enableLogs` удалены: политику данных держит DATA_COLLECTION (тела HTTP не собираем,
 *     user/IP — как на 10.x), логи Sentry не включаются, пока в коде нет Sentry.logger/consoleLoggingIntegration;
 *   - сессии браузера (Release Health): умолчание 11 — `lifecycle: 'page'` (сессия на загрузку страницы), на 10.x
 *     было 'route' (новая сессия на каждую навигацию SPA). Возвращено 'route': цифры Release Health не сдвигаются.
 *     Статус сессии при необработанной ошибке в 11 — `unhandled` вместо `crashed`, настроить это нельзя;
 *   - текст нативной сетевой ошибки fetch: умолчание 11 (`enhanceFetchErrorMessages: 'always'`) дописывает хост ПРЯМО в
 *     `error.message` пропатченного `globalThis.fetch` — и для относительных URL (на 10.x `new URL(url)` без базы
 *     падал на относительном адресе, суффикса не было). Приложение и сторонний код ищут нативный текст («Failed to
 *     fetch», «Load failed», «NetworkError when attempting to fetch resource.»; AI SDK — `message === 'load failed'`):
 *     с суффиксом ` (host)` сетевой обрыв (Safari/iOS, Firefox) перестаёт распознаваться. 'report-only': текст ошибки
 *     приложения нативный, хост дописывается только в значение исключения события Sentry.
 *
 * Трассировки нет: ни sample rate трейсов, ни browser tracing, ни `tracePropagationTargets`, ни `ignoreSpans` — в
 * клиентскую сборку не попадают browser tracing, web-vitals и performance-код @sentry/browser-utils (проверяет
 * test/e2e/client-no-tracing-bundle.test.ts). Исходящие запросы браузера Sentry заголовками trace не метит.
 */

export interface ClientInitInput {
  app: ClientInitOptions['app']
  dsn: string
  release: string | undefined
  tunnel: string
  enabled: boolean
  replaysSessionSampleRate: number
  replaysOnErrorSampleRate: number
  ignoreErrors: (string | RegExp)[]
  beforeSend: ClientInitOptions['beforeSend']
}

export function buildClientSentryOptions(input: ClientInitInput): ClientInitOptions {
  return {
    app: input.app,
    dsn: input.dsn,
    release: input.release,
    tunnel: input.tunnel,
    enabled: input.enabled,
    replaysSessionSampleRate: input.replaysSessionSampleRate,
    replaysOnErrorSampleRate: input.replaysOnErrorSampleRate,
    dataCollection: DATA_COLLECTION,
    attachStacktrace: true,
    normalizeDepth: 8,
    maxValueLength: 2000,
    ignoreErrors: input.ignoreErrors,
    beforeSend: input.beforeSend,
    enhanceFetchErrorMessages: 'report-only',
    debug: false,
    integrations: [
      Sentry.vueIntegration({ app: input.app, attachErrorHandler: false }),
      Sentry.captureConsoleIntegration({ levels: ['warn', 'error'] }),
      Sentry.browserSessionIntegration({ lifecycle: 'route' }),
    ],
  }
}
