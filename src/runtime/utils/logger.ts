import * as Sentry from '@sentry/bun'
import { consoleSandbox } from '@sentry/core'

import {
  buildLoggerReport,
  sendLoggerReport,
  type LoggerReport,
  type SentryBreadcrumb,
  type StackOrigin,
} from './logger-report'

export type { LoggerReport, SentryBreadcrumb } from './logger-report'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface Logger {
  debug: (message: string, ...args: unknown[]) => void
  info: (message: string, ...args: unknown[]) => void
  warn: (message: string, ...args: unknown[]) => void
  error: (message: string, ...args: unknown[]) => void
}

export interface LoggerSink {
  isProduction: boolean
  /* Строка в консоль: `[tag] message ...args`. Для warn/error она не должна доходить до captureConsoleIntegration:
   * issue заводит capture(), и второй issue по тому же вызову был бы дублем. */
  output: (level: LogLevel, tag: string, message: string, args: unknown[]) => void
  /* Для warn/error в prod: console-breadcrumb и одно событие Sentry на вызов (captureMessage с причиной в заголовке
   * либо captureException, когда среди аргументов есть Error). */
  capture: (report: LoggerReport) => void
  addBreadcrumb: (breadcrumb: SentryBreadcrumb) => void
}

/*
 * Issues-first (см. docs/specs/2026-06-18-issues-first-observability-design.md, §3.3):
 *   debug → console-only, off в prod
 *   info  → console + breadcrumb(level=info) — контекст, НЕ Issue
 *   warn  → Issue(level=warning), error → Issue(level=error): issue заводит сам логгер (utils/logger-report.ts:
 *           заголовок `[tag] message: причина`, captureException для Error в args; группировка — по стеку места вызова)
 * Запись в console идёт мимо console-инструментации SDK (consoleSandbox в defaultSink.output), поэтому
 * captureConsoleIntegration второго issue по тому же вызову не заводит; она остаётся для чужого console.warn/error.
 */
export function createLoggerWithSink(tag: string, sink: LoggerSink): Logger {
  function problem(level: 'warn' | 'error', message: string, args: unknown[], origin: StackOrigin): void {
    if (sink.isProduction) {
      sink.capture(buildLoggerReport(level, tag, message, args, origin))
    }
    sink.output(level, tag, message, args)
  }

  /* Стек события обрезается по эти функции: он начинается с вызывающего logger.warn/error. */
  function warn(message: string, ...args: unknown[]): void {
    problem('warn', message, args, warn)
  }

  function error(message: string, ...args: unknown[]): void {
    problem('error', message, args, error)
  }

  return {
    debug(message, ...args) {
      if (sink.isProduction) {
        return
      }
      sink.output('debug', tag, message, args)
    },
    info(message, ...args) {
      sink.output('info', tag, message, args)
      if (sink.isProduction) {
        sink.addBreadcrumb({ category: tag, message, level: 'info', data: args.length > 0 ? { args } : undefined })
      }
    },
    warn,
    error,
  }
}

/* Методы console читаются в момент вызова: внутри consoleSandbox это оригиналы, а не обёртки SDK. */
function write(level: LogLevel, tag: string, message: string, args: unknown[]): void {
  /* oxlint-disable no-console -- logger is the only place that should use console */
  const dispatch = { error: console.error, warn: console.warn, info: console.info, debug: console.debug } as const
  /* oxlint-enable no-console */
  dispatch[level](`[${tag}]`, message, ...args)
}

const defaultSink: LoggerSink = {
  isProduction: process.env.NODE_ENV === 'production',
  output(level, tag, message, args) {
    if (level === 'warn' || level === 'error') {
      consoleSandbox(() => {
        write(level, tag, message, args)
      })
      return
    }
    write(level, tag, message, args)
  },
  capture(report) {
    sendLoggerReport(Sentry, report)
  },
  addBreadcrumb(breadcrumb) {
    Sentry.addBreadcrumb(breadcrumb)
  },
}

const loggerCache = new Map<string, Logger>()

export function createLogger(tag: string): Logger {
  const cached = loggerCache.get(tag)
  if (cached) {
    return cached
  }
  const logger = createLoggerWithSink(tag, defaultSink)
  loggerCache.set(tag, logger)
  return logger
}
