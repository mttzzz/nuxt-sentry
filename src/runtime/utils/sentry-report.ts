import { redactHeaders } from './redact-headers'

interface NitroErrorLike {
  cause?: unknown
  data?: unknown
  message?: string
  statusCode?: number
}

export interface SentryReport {
  extra: Record<string, unknown>
  tags: Record<string, string>
}

/*
 * Событие запроса Nitro 3 (h3 v2) — только то, что читает отчёт: веб-стандартный `req` (Request) и разобранный `url`.
 * Структурный тип, а не `RequestEvent`/`H3Event`: хук ошибок отдаёт событие рантайма как есть, а тест собирает его из
 * обычного Request.
 */
export interface ReportEvent {
  req?: { url?: string; method?: string; headers?: Headers }
  url?: URL
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/*
 * Путь запроса без хоста и без query. У srvx `req.url` абсолютный, у события есть готовый `url`. Query сюда не попадает:
 * `?token=…` в строке `extra.url` скраббер Sentry не видит (он маскирует значения по имени ключа), а `request.query_string`
 * самого SDK у того же события на месте и маскируется.
 */
function requestPath(event: ReportEvent): string | undefined {
  const raw = event.url ?? event.req?.url
  if (raw === undefined) {
    return undefined
  }
  try {
    return new URL(raw, 'http://localhost').pathname
  } catch {
    return String(raw)
  }
}

/*
 * Чистая функция: вытаскиваем из ошибки и события запроса всё, что Sentry должен
 * показать в карточке. Главное — error.data (наш AppErrorData с code/details/causeId)
 * и error.cause (исходная AWS/upstream-ошибка). Без этого sendWithRetry-wrap
 * прячет реальный InvalidAccessKeyId / 5xx в Хранилище-сообщении.
 *
 * `extra.headers` — заголовки запроса строкой JSON; значения секретов (cookie сессии, authorization,
 * token/key/secret в имени) маскируются `[Filtered]` (redact-headers.ts): сырыми они уходили в Sentry на
 * 10.x и 11, а скраббер Sentry ключи внутри строки не видит.
 */
export function buildSentryReport(error: NitroErrorLike, event?: ReportEvent): SentryReport {
  const url = (event && requestPath(event)) ?? 'Unknown URL'
  const method = event?.req?.method ?? 'Unknown Method'
  const headers = event?.req?.headers
    ? JSON.stringify(redactHeaders(Object.fromEntries(event.req.headers)))
    : 'No headers'

  const extra: Record<string, unknown> = { url, method, headers }
  if (isRecord(error.data)) {
    extra.appData = error.data
  }
  if (error.cause !== undefined && error.cause !== null) {
    extra.cause = summarizeCause(error.cause)
  }

  return {
    extra,
    tags: { source: 'nitro-error-hook' },
  }
}

function summarizeCause(cause: unknown): Record<string, unknown> | string {
  if (!isRecord(cause)) {
    return typeof cause === 'string' ? cause : String(cause)
  }
  const summary: Record<string, unknown> = {}
  if (typeof cause.name === 'string') {
    summary.name = cause.name
  }
  if (typeof cause.message === 'string') {
    summary.message = cause.message
  }
  if (isRecord(cause.$metadata) && typeof cause.$metadata.httpStatusCode === 'number') {
    summary.httpStatusCode = cause.$metadata.httpStatusCode
  }
  if (typeof cause.stack === 'string') {
    summary.stack = cause.stack
  }
  return summary
}
