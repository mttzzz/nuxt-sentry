import * as Sentry from '@sentry/bun'

import { type ReportEvent, buildSentryReport } from './sentry-report'

/*
 * Pure handler для nitro error-hook — форвардит ошибку в Sentry.
 *
 * @sentry/bun ловит только process-level uncaught exceptions, а nitro перехватывает
 * ошибки хендлеров внутри request-pipeline и сам конвертит в 500 + лог
 * `[request error] [unhandled]`. Без явного хука 5xx из server/api/* в Sentry не доходят.
 *
 * Default-фильтрация: 4xx (createError HTTPError 401/403/404/422) — ожидаемые
 * user-facing ошибки, в Sentry не шлём, иначе шум.
 *
 * Расширения через options:
 *   - filter(error)  → return false → событие пропускается (после 4xx-skip).
 *     Use case: project-specific skip-паттерны.
 *   - enricher(error, event) → { extra?, tags? } merge'ится поверх default
 *     buildSentryReport (url/method/headers/cause/appData).
 *     Use case: project-specific дополнительный контекст.
 *   Оба получают ошибку и событие ровно такими, какими их отдал хук `error` Nitro 3.
 */

/* Структурное подмножество CapturedErrorContext Nitro 3 (`event?: HTTPEvent`, `tags?: string[]`). */
interface NitroErrorContext {
  event?: ReportEvent
}

export interface CaptureNitroErrorOptions {
  filter?: (error: unknown) => boolean
  enricher?: (error: unknown, event?: unknown) => { extra?: Record<string, unknown>; tags?: Record<string, string> }
}

/* Статус у h3 v2 лежит в `status`, а `statusCode` остался геттером-алиасом: читаем оба. */
function getStatusCode(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined
  }
  if ('status' in error && typeof error.status === 'number') {
    return error.status
  }
  if ('statusCode' in error && typeof error.statusCode === 'number') {
    return error.statusCode
  }
  return undefined
}

/*
 * Неожиданную ошибку обработчика h3 v2 оборачивает в `HTTPError { unhandled: true, cause: <исходная ошибка> }`:
 * тот же стек и сообщение, но тип `HTTPError`. В Sentry уходит исходная — её настоящий тип (TypeError, а не HTTPError) и
 * её собственная цепочка cause; обёртка с копией стека дала бы второе исключение в цепочке. Намеренно брошенный
 * `createError(...)` (без `unhandled`) остаётся как есть.
 */
function unwrapUnhandled(error: unknown): unknown {
  if (typeof error !== 'object' || error === null) {
    return error
  }
  if ('unhandled' in error && error.unhandled === true && 'cause' in error && error.cause instanceof Error) {
    return error.cause
  }
  return error
}

export function captureNitroError(
  error: unknown,
  context: NitroErrorContext,
  options?: CaptureNitroErrorOptions,
): void {
  const statusCode = getStatusCode(error)
  if (statusCode !== undefined && statusCode >= 400 && statusCode < 500) {
    return
  }

  const { filter, enricher } = options ?? {}
  if (filter !== undefined && !filter(error)) {
    return
  }

  const reported = unwrapUnhandled(error)
  const errorLike = (typeof reported === 'object' && reported !== null ? reported : {}) as Parameters<
    typeof buildSentryReport
  >[0]
  const baseReport = buildSentryReport(errorLike, context.event)

  const enrichment = enricher?.(error, context.event) ?? {}
  const extras = { ...baseReport.extra, ...enrichment.extra }
  const tags = { ...baseReport.tags, ...enrichment.tags }
  const tagKeys = Object.keys(tags)

  Sentry.withScope((scope) => {
    scope.setExtras(extras)
    if (tagKeys.length > 0) {
      scope.setTags(tags)
    }
    Sentry.captureException(reported, {
      mechanism: { handled: false, type: 'nitro' },
    })
  })
}
