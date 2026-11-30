import { consoleSandbox } from '@sentry/core'
import { addBreadcrumb, captureException, getCurrentScope, isEnabled } from '@sentry/vue'

import { buildLoggerReport, sendLoggerReport, type ReportingSdk, type StackOrigin } from './logger-report'

export interface ClientLogger {
  warn: (message: string, ...args: unknown[]) => void
  error: (message: string, ...args: unknown[]) => void
}

const loggerCache = new Map<string, ClientLogger>()

/*
 * Из @sentry/vue логгеру нужны четыре функции (ReportingSdk): они импортируются поимённо и собираются в `sdk`.
 * Пространство имён (`import * as Sentry` и `sendLoggerReport(Sentry, …)`) значением передавать НЕЛЬЗЯ. Объект
 * пространства имён обязан содержать ВСЕ экспорты модуля, поэтому сборщик оставляет в entry каждой страницы весь
 * @sentry/browser, а не эти четыре функции: replay (rrweb), feedback, replayCanvas, profiling, flag-интеграции. Так было
 * до 0.18.1. Замер ai.pushka.biz (сборка в дорожке; в собранном dist заменена одна эта строка — на объект-делегат с
 * именованными импортами): начальный JS страницы, 101 файл, 1 905 393 → 1 641 410 байт raw и 601 994 → 516 736 gzip
 * (−264 КБ raw, −85 КБ gzip, −14 %); чанк с этим кодом весил 439 КБ raw / 147 КБ gzip, rrweb и feedback пропали из всех
 * чанков. Обращение по имени (`Sentry.addBreadcrumb(…)`, как в plugin.client.ts, client-init-options.ts, session-replay.ts)
 * tree-shaking не ломает — ломает само значение `Sentry`.
 *
 * Пакет именно `@sentry/vue`, тот, которым приложение делает init: вторая копия @sentry/core при дрейфе версий держит свой
 * клиент и scope, и событие молча ушло бы в пустоту (так же в chunk-reload-report.ts). Серверный logger.ts на размер не
 * влияет — на сервере @sentry/* вынесен в node_modules сборки, — и остаётся с пространством имён @sentry/bun.
 *
 * Возврат утечки ловит e2e test/e2e/client-logger-bundle.test.ts: настоящая сборка фикстуры, чей клиентский код вызывает
 * createLogger из `@mttzzz/nuxt-sentry/logger/client`, и поиск в её клиентских чанках кода, который попадает туда только с
 * пространством имён целиком (feedbackIntegration, replayCanvasIntegration).
 */
const sdk: ReportingSdk = { addBreadcrumb, captureException, getCurrentScope, isEnabled }

/*
 * Issues-first: warn/error заводят issue сами — captureMessage с заголовком `[tag] message: причина` и стеком места
 * вызова (по нему Sentry и группирует) либо captureException, когда среди аргументов есть Error (utils/logger-report.ts,
 * та же логика, что у серверного логгера). Строка в console идёт мимо console-инструментации SDK (consoleSandbox),
 * поэтому captureConsoleIntegration (plugin.client.ts) второго issue по тому же вызову не заводит; она остаётся для
 * чужого console.warn/error.
 */
export function createLogger(tag: string): ClientLogger {
  const cached = loggerCache.get(tag)
  if (cached) {
    return cached
  }

  function emit(level: 'warn' | 'error', message: string, args: unknown[], origin: StackOrigin): void {
    sendLoggerReport(sdk, buildLoggerReport(level, tag, message, args, origin))
    consoleSandbox(() => {
      /* oxlint-disable no-console -- logger is the only place that should use console */
      if (level === 'error') {
        console.error(`[${tag}]`, message, ...args)
      } else {
        console.warn(`[${tag}]`, message, ...args)
      }
      /* oxlint-enable no-console */
    })
  }

  /* Стек события обрезается по эти функции: он начинается с вызывающего logger.warn/error. */
  function warn(message: string, ...args: unknown[]): void {
    emit('warn', message, args, warn)
  }

  function error(message: string, ...args: unknown[]): void {
    emit('error', message, args, error)
  }

  const logger: ClientLogger = { warn, error }
  loggerCache.set(tag, logger)
  return logger
}
