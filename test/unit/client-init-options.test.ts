import { hasSpansEnabled } from '@sentry/core'
import * as Sentry from '@sentry/vue'
import { describe, expect, it, vi } from 'vitest'

import { buildClientSentryOptions } from '../../src/runtime/utils/client-init-options'
import { DATA_COLLECTION } from '../../src/runtime/utils/data-collection'

/* Фабрика интеграции у SDK не показывает свои опции: lifecycle сессии проверяем по аргументам вызова. */
vi.mock('@sentry/vue', async (importOriginal) => {
  const actual = await importOriginal<typeof Sentry>()
  return { ...actual, browserSessionIntegration: vi.fn(actual.browserSessionIntegration) }
})

const BASE = {
  app: undefined,
  dsn: 'https://key@o0.ingest.sentry.io/1',
  release: 'client-test',
  tunnel: '/api/sentry-tunnel',
  enabled: false,
  replaysSessionSampleRate: 0,
  replaysOnErrorSampleRate: 0,
  ignoreErrors: ['noise'],
  beforeSend: (event: Sentry.ErrorEvent) => event,
} satisfies Parameters<typeof buildClientSentryOptions>[0]

describe('клиентский Sentry: итоговая конфигурация', () => {
  it('удалённые в 11 опции не передаются: sendDefaultPii, enableLogs', () => {
    const options = buildClientSentryOptions(BASE)
    expect(Object.keys(options)).not.toContain('sendDefaultPii')
    expect(Object.keys(options)).not.toContain('enableLogs')
  })

  it('опции: стек у captureMessage, глубина, длина значений, туннель, release', () => {
    expect(buildClientSentryOptions(BASE)).toMatchObject({
      attachStacktrace: true,
      normalizeDepth: 8,
      maxValueLength: 2000,
      tunnel: '/api/sentry-tunnel',
      release: 'client-test',
      debug: false,
    })
  })

  it('политика сбора данных на клиенте та же: как на 10.x с sendDefaultPii, без тел HTTP', () => {
    const { dataCollection } = buildClientSentryOptions(BASE)
    const client = new Sentry.BrowserClient({
      dsn: BASE.dsn,
      enabled: false,
      dataCollection,
      integrations: [],
      stackParser: Sentry.defaultStackParser,
      transport: Sentry.makeFetchTransport,
    })
    expect(client.getDataCollectionOptions()).toEqual({
      userInfo: true,
      cookies: true,
      httpHeaders: { request: true, response: true },
      httpBodies: [],
      urlQueryParams: true,
      graphQL: { document: true, variables: true },
      genAI: { inputs: true, outputs: true },
      mcp: { inputs: false, outputs: false },
      databaseQueryData: true,
      queues: false,
      stackFrameVariables: true,
      frameContextLines: 7,
    })
    expect(buildClientSentryOptions(BASE).dataCollection).toBe(DATA_COLLECTION)
  })

  it('интеграции: Vue, console → issue, сессии браузера по-прежнему на каждую навигацию; browser tracing нет', () => {
    const { integrations } = buildClientSentryOptions(BASE)
    expect(Array.isArray(integrations)).toBe(true)
    expect((integrations as { name: string }[]).map((integration) => integration.name)).toEqual([
      'Vue',
      'CaptureConsole',
      'BrowserSession',
    ])
    expect(Sentry.browserSessionIntegration).toHaveBeenCalledWith({ lifecycle: 'route' })
  })

  it('трассировки нет: спаны выключены, ни sample rate, ни tracesSampler, ни propagation, ни ignoreSpans', () => {
    const options = buildClientSentryOptions(BASE)

    expect(hasSpansEnabled(options)).toBe(false)
    for (const key of ['tracesSampleRate', 'tracesSampler', 'tracePropagationTargets', 'ignoreSpans']) {
      expect(Object.keys(options), key).not.toContain(key)
    }
  })
})
