/*
 * Опыт «логгер заводит issue сам» для server-logger.test.ts: настоящий `Sentry.init` с опциями модуля
 * (buildServerSentryOptions: captureConsoleIntegration, normalize*-beforeSend), настоящий createLogger из модуля и
 * приёмник конвертов вместо Sentry. Печатает JSON-сводку: что ушло событиями и какие вызовы увидел console.
 *
 * Запускается ПОД BUN отдельным процессом с NODE_ENV=production (логгер включает Sentry только в production):
 * Sentry.init патчит console, Bun.serve и globalThis.fetch на весь процесс, и в воркере vitest этого делать нельзя.
 *
 * Порядок `events` в сводке — порядок, в котором конверты дошли до приёмника, а не порядок вызовов логгера: каждое
 * событие уходит отдельным параллельным запросом и под нагрузкой обгоняет соседей. Поэтому тест выбирает события по
 * содержимому (заголовок, метка `site` в аргументах), а не по позиции. `consoleCalls` пишется синхронно — в порядке вызовов.
 */
import * as Sentry from '@sentry/bun'

import { createLogger } from '../../../src/runtime/utils/logger'
import { buildServerSentryOptions } from '../../../src/runtime/utils/server-init-options'

interface Received {
  body: string
}

const trapEnvelopes: Received[] = []

/* Приёмник создаётся ДО init: его Bun.serve не инструментируется. */
const trap = Bun.serve({
  port: 0,
  async fetch(request) {
    trapEnvelopes.push({ body: await request.text() })
    return new Response('{}')
  },
})

/*
 * Вызовы console записываем ДО init: init оборачивает уже мои функции, поэтому consoleSandbox логгера отдаёт именно их,
 * а запись идёт и в настоящий stderr. Так видно, с какими аргументами логгер написал строку и сколько раз.
 */
const consoleCalls: { level: string; args: unknown[] }[] = []
for (const level of ['warn', 'error', 'info', 'debug'] as const) {
  const real = console[level].bind(console)
  console[level] = (...args: unknown[]) => {
    consoleCalls.push({ level, args })
    real(...args)
  }
}

Sentry.init(
  buildServerSentryOptions({
    dsn: `http://key@127.0.0.1:${String(trap.port)}/1`,
    release: 'logger-test',
    enabled: true,
    cachePrefix: 'logger:',
    tracesSampleRate: 0,
    queueTracesSampleRate: 0,
    ignoredRoutes: [],
  }),
)

const jobs = createLogger('jobs')
const amo = createLogger('amo-engine')

/* Имена функций важны: стек события обязан начинаться с вызывающего, а не с обвязки логгера. */
function pgBossSite(): void {
  jobs.error('pg-boss: error', {
    error: 'server shutting down (Queue: emails.send, Worker: 6f1c2a8e-3b7d-4c11-9a52-0e4f8d2b7c13)',
    suppressed: 0,
  })
}
function commandSite(id: number): void {
  amo.warn(`Команда amo.update (#${String(id)}) упала`)
}
function errorArgSite(): void {
  jobs.error('Task sync failed', new TypeError('boom-typed'))
}
function objectErrorSite(): void {
  jobs.warn('Источник files упал (http)', { error: new Error('upstream 502') })
}
function infoSite(): void {
  jobs.info('synced', { count: 5 })
}
/* Одно сообщение из двух разных мест. Метка `site` в аргументах — то, по чему тест отличает события: порядок их
   прихода в приёмник случаен. */
function sourceOneSite(): void {
  amo.warn('Источник недоступен', { error: 'ECONNRESET', site: 'one' })
}
function sourceTwoSite(): void {
  amo.warn('Источник недоступен', { error: 'ECONNRESET', site: 'two' })
}
/* Цепочка вызовов: стек события обязан дойти от листа до самого верха. */
function entrySite(): void {
  middleSite()
}
function middleSite(): void {
  leafSite()
}
function leafSite(): void {
  jobs.warn('вложенный вызов')
}

pgBossSite()
/* Одно и то же место вызова, разные id в сообщении: стек обязан получиться одинаковым. */
for (const id of [12345, 67890]) {
  commandSite(id)
}
errorArgSite()
objectErrorSite()
infoSite()
sourceOneSite()
sourceTwoSite()
entrySite()
/* Контроль: чужой console.error по-прежнему становится событием через captureConsoleIntegration. */
// oxlint-disable-next-line no-console -- Контроль канала захвата консоли
console.error('[third-party]', 'raw console call', new Error('third-party-error'))

await Sentry.flush(3000)
await Bun.sleep(300)
await Sentry.flush(3000)

interface EnvelopeEvent {
  message?: string
  level?: string
  logger?: string
  fingerprint?: string[]
  tags?: Record<string, string>
  extra?: Record<string, unknown>
  exception?: { values?: { type?: string; value?: string; mechanism?: { type?: string; synthetic?: boolean } }[] }
  threads?: {
    values?: { stacktrace?: { frames?: { function?: string; in_app?: boolean; lineno?: number; colno?: number }[] } }[]
  }
  breadcrumbs?: { category?: string; message?: string; level?: string; data?: { logger?: string } }[]
}

function parseEvents(raw: string): EnvelopeEvent[] {
  const lines = raw.split('\n').filter(Boolean)
  const events: EnvelopeEvent[] = []
  for (let index = 1; index < lines.length; index += 2) {
    const header = JSON.parse(lines[index] ?? '{}') as { type?: string }
    if (header.type === 'event') {
      events.push(JSON.parse(lines[index + 1] ?? 'null') as EnvelopeEvent)
    }
  }
  return events
}

const events = trapEnvelopes.flatMap((received) => parseEvents(received.body))
process.stdout.write(`${JSON.stringify({ events, consoleCalls })}\n`)

trap.stop(true)
process.exit(0)
