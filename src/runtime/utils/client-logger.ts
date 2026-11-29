import { consoleSandbox } from '@sentry/core'
import * as Sentry from '@sentry/vue'

import { buildLoggerReport, sendLoggerReport, type StackOrigin } from './logger-report'

export interface ClientLogger {
  warn: (message: string, ...args: unknown[]) => void
  error: (message: string, ...args: unknown[]) => void
}

const loggerCache = new Map<string, ClientLogger>()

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
    sendLoggerReport(Sentry, buildLoggerReport(level, tag, message, args, origin))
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
