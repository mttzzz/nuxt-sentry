import { consoleIntegration, type Envelope, type Event } from '@sentry/core'
import * as Sentry from '@sentry/vue'

import { createClientBeforeSend } from '../../../src/runtime/utils/before-send'

/*
 * Настоящий клиент Sentry в процессе теста: captureConsoleIntegration (как в init модуля) и console-крошки SDK, а
 * вместо сети — запись конвертов. Нужен, чтобы «логгер не плодит второй issue по своей console-строке» проверялся
 * на настоящей console-инструментации SDK, а не на её подделке. beforeSend — настоящий композитный из модуля.
 *
 * Консоль инструментируется ОДИН раз за процесс, поэтому spyOn(console, …) в тесте нужно ставить ДО install:
 * SDK запомнит спай как «оригинальный» console-метод, и consoleSandbox логгера будет писать именно в него.
 */
export interface CaptureClient {
  /* События, дошедшие до транспорта (после beforeSend модуля) с прошлого вызова; список после вызова пуст. Порядок
     в списке — не контракт: тесты выбирают события по содержимому, а не по позиции. */
  drain: () => Promise<Event[]>
  dispose: () => Promise<void>
}

export function installCaptureClient(): CaptureClient {
  const envelopes: Envelope[] = []
  const client = new Sentry.BrowserClient({
    dsn: 'https://key@o0.ingest.sentry.io/1',
    enabled: true,
    attachStacktrace: true,
    stackParser: Sentry.defaultStackParser,
    beforeSend: createClientBeforeSend((event) => event, new Set()),
    integrations: [Sentry.captureConsoleIntegration({ levels: ['warn', 'error'] }), consoleIntegration()],
    transport: () => ({
      send: (envelope) => {
        envelopes.push(envelope)
        return Promise.resolve({})
      },
      flush: () => Promise.resolve(true),
    }),
  })
  Sentry.getCurrentScope().setClient(client)
  client.init()

  return {
    async drain() {
      await client.flush(2000)
      return envelopes
        .splice(0)
        .flatMap(([, items]) =>
          items.flatMap(([header, payload]) => (header.type === 'event' ? [payload as Event] : [])),
        )
    },
    async dispose() {
      await client.close()
      Sentry.getCurrentScope().setClient(undefined)
    },
  }
}
