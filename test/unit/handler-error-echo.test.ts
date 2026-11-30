import type { ErrorEvent, Event } from '@sentry/core'
import { describe, expect, it } from 'vitest'

import { isHandlerErrorConsoleEcho } from '../../src/runtime/utils/before-send'
import { buildServerSentryOptions } from '../../src/runtime/utils/server-init-options'

/* Необработанная ошибка обработчика в виде h3 v2: HTTPError с `unhandled: true`, исходная ошибка лежит в `cause`. */
function unhandledHandlerError(): Error {
  return Object.assign(new Error('x', { cause: new Error('x') }), { unhandled: true })
}

/* Событие captureConsoleIntegration: logger 'console' и mechanism auto.core.capture_console. */
function echoEvent(): Event {
  return {
    logger: 'console',
    exception: {
      values: [{ type: 'Error', value: 'x', mechanism: { type: 'auto.core.capture_console', handled: false } }],
    },
  }
}

describe('isHandlerErrorConsoleEcho', () => {
  it('консольное событие с необработанной ошибкой h3 в hint — эхо хука error', () => {
    expect(isHandlerErrorConsoleEcho(echoEvent(), { originalException: unhandledHandlerError() })).toBe(true)
  })

  it('обычный console.error(Error) без метки unhandled — не эхо', () => {
    expect(isHandlerErrorConsoleEcho(echoEvent(), { originalException: new Error('y') })).toBe(false)
  })

  it('намеренный createError (unhandled: false) — не эхо', () => {
    const intended = Object.assign(new Error('x'), { unhandled: false })
    expect(isHandlerErrorConsoleEcho(echoEvent(), { originalException: intended })).toBe(false)
  })

  it('событие не из консоли (хук error, mechanism nitro) с тем же hint — не эхо', () => {
    const event: Event = {
      exception: { values: [{ type: 'Error', value: 'x', mechanism: { type: 'nitro', handled: false } }] },
    }
    expect(isHandlerErrorConsoleEcho(event, { originalException: unhandledHandlerError() })).toBe(false)
  })

  it('без hint и с не-объектом в originalException — не эхо', () => {
    expect(isHandlerErrorConsoleEcho(echoEvent())).toBe(false)
    expect(isHandlerErrorConsoleEcho(echoEvent(), {})).toBe(false)
    expect(isHandlerErrorConsoleEcho(echoEvent(), { originalException: 'unhandled' })).toBe(false)
  })
})

describe('серверный beforeSend модуля: эхо необработанной ошибки h3', () => {
  const { beforeSend } = buildServerSentryOptions({
    dsn: 'http://key@127.0.0.1:9/1',
    release: undefined,
    enabled: true,
    cachePrefix: 'test:',
    tracesSampleRate: 0,
    queueTracesSampleRate: 0,
    ignoredRoutes: [],
  })

  it('эхо отбрасывается, обычное консольное событие остаётся', async () => {
    const echo = await beforeSend?.(echoEvent() as ErrorEvent, { originalException: unhandledHandlerError() })
    expect(echo).toBeNull()
    const plain = await beforeSend?.(echoEvent() as ErrorEvent, { originalException: new Error('y') })
    expect(plain).not.toBeNull()
  })
})
