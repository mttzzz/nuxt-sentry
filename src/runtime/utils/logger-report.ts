import type * as SentryCore from '@sentry/core'

import { clip } from './clip'

/*
 * Общая часть серверного (logger.ts) и браузерного (client-logger.ts) логгера: что именно уходит в Sentry по
 * logger.warn/error. Решение 29.11.2026 (docs/specs/2026-06-18-issues-first-observability-design.md, §3.3, §9):
 * issue заводит сам логгер, а не captureConsoleIntegration по его console-строке.
 *
 * Почему не captureConsole. Он склеивает аргументы `safeJoin(args, ' ')` — `String()` от всего, что не строка, —
 * и объект превращается в `[object Object]` (claims CLAIMS-PUSHKA-BIZ-1B: `console.error: [jobs] pg-boss: error
 * [object Object]`, а настоящая причина «server shutting down» лежала только в Extra Data). Если среди аргументов
 * есть Error, он зовёт captureException(error), и `[tag] message` из заголовка пропадает.
 *
 * Что уходит теперь:
 *   — среди аргументов есть Error: captureException(error) — настоящий стек и группировка по умолчанию, заголовок —
 *     сама ошибка; `[tag] message` лежит в extra.logger;
 *   — иначе captureMessage(`[tag] message: причина`) со стеком вызывающего.
 *
 * Группировка — по стеку места вызова, как до 0.17.0: fingerprint у captureMessage НЕ задаётся. Сообщение и причина
 * живут только в заголовке (и extra), поэтому интерполированные значения — id, email, `String(err)` — один issue не
 * дробят; текстовый fingerprint раздробил бы его на каждое такое значение. Стек событию даёт `attachStacktrace: true`
 * в init модуля (server-init-options.ts, client-init-options.ts): из syntheticException, который логгер снимает сам
 * (кадры логгера срезаны), SDK строит стек, а beforeSend (normalizeMessageEvent) переносит его в threads — по нему
 * Sentry и группирует. Глубину стека держит Error.stackTraceLimit = 50 (instrument.server.ts, plugin.client.ts).
 */

export interface SentryBreadcrumb {
  category: string
  message: string
  level: 'info' | 'warning' | 'error'
  data?: Record<string, unknown>
}

/* Функция, на которой обрезается синтетический стек: кадры от неё и выше — обвязка логгера. */
export type StackOrigin = (...args: never[]) => unknown

export interface LoggerReport {
  /* Уровень Sentry: logger.warn → 'warning', logger.error → 'error'. */
  level: 'warning' | 'error'
  tag: string
  message: string
  args: unknown[]
  /* `[tag] message` и, если причина есть, `: причина` (см. loggerTitle). */
  title: string
  /* Первый Error среди аргументов — как у captureConsole: тогда уходит captureException с его стеком. */
  error: Error | undefined
  /* Стек вызывающего для captureMessage: без кадров логгера. У отчёта с error не нужен. */
  syntheticException: Error | undefined
}

/* Из SDK логгеру нужны только эти вызовы. Берём их у пакета, которым приложение делает init (@sentry/bun на сервере,
 * @sentry/vue в браузере), а не у @sentry/core напрямую: вторая копия ядра при дрейфе версий держит свой
 * экземпляр scope и клиента — события молча уходили бы в пустоту. */
export type ReportingSdk = Pick<
  typeof SentryCore,
  'addBreadcrumb' | 'captureException' | 'getCurrentScope' | 'isEnabled'
>

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu
const UUID_MASK = '<uuid>'
const WHITESPACE = /\s+/gu
const LINE_BREAK = /\r?\n/u

/* Причина в заголовке: одна строка, не длиннее. Длиннее — режется с «…» на конце (всего 120 знаков). */
const CAUSE_MAX_LENGTH = 120

/* Обычный объект: литерал или JSON.parse. Экземпляры классов не берём — читать их свойства (геттеры) логгеру нельзя. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/* Строка как есть; у Error и объекта — строка в поле message; остальное (число, null) причиной не считается. */
function messageOf(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value
  }
  if (typeof value === 'object' && value !== null) {
    const { message } = value as { message?: unknown }
    return typeof message === 'string' ? message : undefined
  }
  return undefined
}

/* Первый Error среди аргументов — тот же выбор, что у captureConsoleIntegration. Логгер читает чужие аргументы и не
 * должен ронять вызывающего: отозванный Proxy бросает уже на instanceof. */
function firstError(args: readonly unknown[]): Error | undefined {
  try {
    return args.find((arg) => arg instanceof Error)
  } catch {
    return undefined
  }
}

/* Сообщение первого Error; иначе поле `error` первого обычного объекта среди аргументов:
 * `logger.error('pg-boss: error', { error: text, suppressed })`. Геттер, бросающий при чтении, — «причины нет». */
function rawCause(error: Error | undefined, args: readonly unknown[]): string | undefined {
  if (error !== undefined) {
    return error.message
  }
  try {
    const holder = args.find((arg) => isPlainObject(arg))
    return isPlainObject(holder) ? messageOf(holder.error) : undefined
  } catch {
    return undefined
  }
}

/* Первая строка, UUID → `<uuid>`, пробелы схлопнуты, не длиннее CAUSE_MAX_LENGTH. Пустая причина — нет причины. */
function causeLine(error: Error | undefined, args: readonly unknown[]): string | undefined {
  const [first = ''] = (rawCause(error, args) ?? '').trim().split(LINE_BREAK, 1)
  const line = first.replaceAll(UUID, UUID_MASK).replaceAll(WHITESPACE, ' ').trim()
  if (line === '') {
    return undefined
  }
  return line.length > CAUSE_MAX_LENGTH ? `${clip(line, CAUSE_MAX_LENGTH - 1)}…` : line
}

/* `[tag] message`, плюс `: причина`, когда она есть. Текст сообщения — как его написал разработчик, без масок: заголовок
 * читают люди (и Telegram), а группировку от значений в нём защищает то, что она идёт по стеку, а не по тексту. */
export function loggerTitle(tag: string, message: string, args: readonly unknown[]): string {
  const cause = causeLine(firstError(args), args)
  return cause === undefined ? `[${tag}] ${message}` : `[${tag}] ${message}: ${cause}`
}

/*
 * Синтетический стек вызывающего. `Error.captureStackTrace(error, origin)` (V8, JavaScriptCore — Safari и Bun)
 * отбрасывает кадры от `origin` и выше — обвязку логгера, — и стек в issue начинается с места, где вызвали
 * logger.warn/error. Движок без метода (Firefox) отдаёт целый стек: кадры логгера в нём постоянны, а места вызова
 * по-прежнему различаются глубже, так что группировка не страдает (culprit — кадр логгера).
 * `.stack` здесь не читается: строка стека собирается лениво, и только если событие действительно строится.
 */
function stackFrom(origin: StackOrigin): Error {
  const error = new Error('logger call site')
  const { captureStackTrace } = Error as { captureStackTrace?: (target: object, omitFrom?: StackOrigin) => void }
  captureStackTrace?.call(Error, error, origin)
  return error
}

export function buildLoggerReport(
  level: 'warn' | 'error',
  tag: string,
  message: string,
  args: unknown[],
  origin: StackOrigin,
): LoggerReport {
  const error = firstError(args)
  return {
    level: level === 'warn' ? 'warning' : 'error',
    tag,
    message,
    args,
    title: loggerTitle(tag, message, args),
    error,
    syntheticException: error === undefined ? stackFrom(origin) : undefined,
  }
}

/* Console-breadcrumb той же формы, что у console-интеграции SDK (`data.arguments` — аргументы console.error как они
 * есть, из них Session Replay строит свою консоль); сообщение — заголовок, а не `String()` от аргументов. */
function consoleBreadcrumb(report: LoggerReport): SentryBreadcrumb {
  return {
    category: 'console',
    message: report.title,
    level: report.level,
    data: { arguments: [`[${report.tag}]`, report.message, ...report.args], logger: 'console' },
  }
}

/*
 * Отправка отчёта: console-breadcrumb, затем одно событие — порядок как у SDK, который по console-строке логгера
 * добавил бы крошку и завёл событие (consoleIntegration на сервере, breadcrumbsIntegration в браузере, дальше
 * captureConsole). Строка логгера теперь идёт мимо SDK (consoleSandbox отключает все его console-обработчики), поэтому
 * крошка кладётся явно: контекст следующих событий и консоль в Session Replay остаются. SDK выключен (SENTRY_DISABLED,
 * localhost, dev) — ни крошки, ни события: логгер пишет только в консоль.
 *
 * `getCurrentScope().captureMessage`, а не `Sentry.captureMessage`: только метод scope принимает syntheticException
 * (стек без кадров логгера). Тег source и extra — через captureContext: они действуют только на это событие и не
 * протекают в scope запроса. fingerprint не задаётся: группировка по стеку (см. шапку файла).
 */
export function sendLoggerReport(sdk: ReportingSdk, report: LoggerReport): void {
  if (!sdk.isEnabled()) {
    return
  }
  sdk.addBreadcrumb(consoleBreadcrumb(report))
  const { level, tag, message, args } = report
  if (report.error !== undefined) {
    sdk.captureException(report.error, { level, tags: { source: tag }, extra: { logger: `[${tag}] ${message}`, args } })
    return
  }
  sdk.getCurrentScope().captureMessage(report.title, level, {
    syntheticException: report.syntheticException,
    captureContext: { level, tags: { source: tag }, extra: { message, args } },
  })
}
