import { createSentryStaleChunkFilter } from '@mttzzz/nuxt-stale-deploy-guard/sentry'
import { Scope, createTransport, eventFiltersIntegration, type Event } from '@sentry/core'
import { ServerRuntimeClient } from '@sentry/core/server'

import { createClientBeforeSend } from '../../../src/runtime/utils/before-send'
import { buildIgnoreErrors } from '../../../src/runtime/utils/ignore-errors'

/*
 * Сквозной прогон через настоящий клиент Sentry: ignoreErrors (eventFiltersIntegration) → beforeSend клиента
 * (createClientBeforeSend с реальным staleChunkFilter guard'а) → транспорт. Ровно та цепочка, в которой отчёт молча
 * терялся бы, окажись его заголовок в ignoreErrors или пойди он через staleChunkFilter, а событие вкладки — срезалось
 * бы из-за чужого breadcrumb'а в ленте.
 *
 * `scope` — лента вкладки: `consoleBreadcrumb` кладёт в неё свежий console.error с этим текстом (то, что видит
 * staleChunkFilter в окне 5 с перед событием); остальные breadcrumbs тест добавляет в scope сам.
 */
export interface Pipeline {
  scope: Scope
  /* События, дошедшие до транспорта после этой отправки (после ignoreErrors и beforeSend). */
  send: (event: Event) => Promise<Event[]>
}

export function createPipeline(options: { consoleBreadcrumb?: string } = {}): Pipeline {
  const envelopes: string[] = []
  const client = new ServerRuntimeClient({
    dsn: 'https://key@o0.ingest.sentry.io/1',
    integrations: [eventFiltersIntegration()],
    ignoreErrors: buildIgnoreErrors(),
    beforeSend: createClientBeforeSend(createSentryStaleChunkFilter(), new Set()),
    stackParser: () => [],
    transport: () =>
      createTransport({ recordDroppedEvent: () => {} }, (request) => {
        envelopes.push(String(request.body))
        return Promise.resolve({ statusCode: 200 })
      }),
  })
  client.init()
  const scope = new Scope()
  scope.setClient(client)
  if (options.consoleBreadcrumb !== undefined) {
    scope.addBreadcrumb({ category: 'console', level: 'error', message: options.consoleBreadcrumb })
  }

  async function send(event: Event): Promise<Event[]> {
    envelopes.length = 0
    client.captureEvent(event, undefined, scope)
    await client.flush(2000)
    return envelopes.map((envelope) => JSON.parse(envelope.split('\n')[2] ?? '{}') as Event)
  }
  return { scope, send }
}
