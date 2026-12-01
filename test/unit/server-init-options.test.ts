import { type Integration, hasSpansEnabled } from '@sentry/core'
import { describe, expect, it } from 'vitest'

import { buildServerIntegrations, buildServerSentryOptions } from '../../src/runtime/utils/server-init-options'

/* Дефолты SDK подменены именами: фильтр работает только по ним. */
const SDK_DEFAULTS = ['Http', 'RequestData', 'ContextLines', 'Fetch', 'Dedupe', 'NodeSystemError']

function defaultsOf(names: string[]): Integration[] {
  return names.map((name) => ({ name }))
}

const INPUT = {
  dsn: 'http://key@127.0.0.1:9/1',
  release: undefined,
  enabled: true,
}

function integrationNames(): string[] {
  const { integrations } = buildServerSentryOptions(INPUT)
  if (typeof integrations !== 'function') {
    throw new TypeError('Опции модуля обязаны отдавать integrations функцией от дефолтов SDK')
  }
  return integrations(defaultsOf(SDK_DEFAULTS)).map(({ name }) => name)
}

describe('серверные интеграции', () => {
  it('снятое на 11 ради поведения 10.x не возвращается: Fetch, Dedupe, NodeSystemError', () => {
    const names = integrationNames()

    expect(names).not.toContain('Fetch')
    expect(names).not.toContain('Dedupe')
    expect(names).not.toContain('NodeSystemError')
  })

  it('прочие дефолты SDK остаются, свои интеграции модуля добавлены после них', () => {
    const names = integrationNames()

    expect(names).toEqual([
      'Http',
      'RequestData',
      'ContextLines',
      'BunServer',
      'BunHttpServer',
      'CaptureConsole',
      'OtelEventTrace',
    ])
  })

  it('интеграций, которые рисуют только спаны, модуль не добавляет: Redis, PostgresJs', () => {
    const names = buildServerIntegrations(defaultsOf(SDK_DEFAULTS)).map(({ name }) => name)

    expect(names).not.toContain('Redis')
    expect(names).not.toContain('PostgresJs')
  })
})

describe('серверный Sentry: трассировки нет', () => {
  it('спаны выключены: ни sample rate трейсов, ни tracesSampler в опциях нет', () => {
    const options = buildServerSentryOptions(INPUT)

    expect(hasSpansEnabled(options)).toBe(false)
    for (const key of ['tracesSampleRate', 'tracesSampler']) {
      expect(Object.keys(options), key).not.toContain(key)
    }
  })

  it('заголовки sentry-trace и baggage во внешние запросы не уходят: tracePropagationTargets пуст', () => {
    expect(buildServerSentryOptions(INPUT).tracePropagationTargets).toEqual([])
  })
})
