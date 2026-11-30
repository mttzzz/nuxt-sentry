import { beforeEach, describe, expect, it, vi } from 'vitest'

import type captureErrorsPluginType from '../../src/runtime/server/plugin-capture-errors'

const mocks = vi.hoisted(() => ({
  setUser: vi.fn(),
  isInitialized: vi.fn(() => true),
  captureNitroError: vi.fn(),
  getRequestIP: vi.fn((event: { req: Request }) => event.req.headers.get('x-forwarded-for')?.split(',')[0]?.trim()),
  filter: vi.fn(() => true),
  enricher: vi.fn(() => ({})),
  config: { instrumentInjected: true },
}))

vi.mock('@sentry/bun', () => ({ setUser: mocks.setUser, isInitialized: mocks.isInitialized }))
/* Модуль nuxt/server резолвится только внутри сборки Nuxt (рантайм-конфиг подставляет сборщик сервера). */
vi.mock('nuxt/server', () => ({ getRequestIP: mocks.getRequestIP }))
/* Виртуальные модули сборки: шаблоны .nuxt, alias добавляет module.ts. */
vi.mock('#nuxt-sentry/error-filter', () => ({ default: mocks.filter }))
vi.mock('#nuxt-sentry/error-enricher', () => ({ default: mocks.enricher }))
vi.mock('#nuxt-sentry/config', () => mocks.config)
vi.mock('../../src/runtime/utils/capture-nitro-error', () => ({ captureNitroError: mocks.captureNitroError }))

type Hook = (...args: unknown[]) => void

/* Минимум от NitroApp: плагин регистрирует хуки в `hooks`. */
function makeNitroApp() {
  const hooks = new Map<string, Hook[]>()
  return {
    hooks: {
      hook: (name: string, handler: Hook) => {
        hooks.set(name, [...(hooks.get(name) ?? []), handler])
      },
    },
    call: (name: string, ...args: unknown[]) => {
      for (const handler of hooks.get(name) ?? []) {
        handler(...args)
      }
    },
    names: () => [...hooks.keys()],
  }
}

type PluginArg = Parameters<typeof captureErrorsPluginType>[0]

const { default: captureErrorsPlugin } = await import('../../src/runtime/server/plugin-capture-errors')
const { default: userContextPlugin } = await import('../../src/runtime/server/plugin-user-context')

function requestEvent(headers: Record<string, string>, user?: Record<string, unknown>) {
  return { req: new Request('http://localhost/api/x', { headers }), context: { user } }
}

describe('plugin-capture-errors (Nitro 3)', () => {
  beforeEach(() => {
    mocks.captureNitroError.mockClear()
    mocks.isInitialized.mockReturnValue(true)
    mocks.config.instrumentInjected = true
    Reflect.deleteProperty(globalThis, Symbol.for('@mttzzz/nuxt-sentry:server-instrumented'))
  })

  it('вешается на хук `error` и отдаёт ошибку, контекст и filter/enricher проекта в captureNitroError', () => {
    const app = makeNitroApp()
    captureErrorsPlugin(app as unknown as PluginArg)

    expect(app.names()).toEqual(['error'])
    const error = new Error('boom')
    const ctx = { event: { req: new Request('http://localhost/api/x') }, tags: ['request'] }
    app.call('error', error, ctx)

    expect(mocks.captureNitroError).toHaveBeenCalledWith(error, ctx, { filter: mocks.filter, enricher: mocks.enricher })
  })

  it('сборка обещала init (instrumentInjected), а Sentry не поднят → плагин бросает при старте', () => {
    mocks.isInitialized.mockReturnValue(false)
    expect(() => {
      captureErrorsPlugin(makeNitroApp() as unknown as PluginArg)
    }).toThrow('Sentry.init')
  })

  it('метка модуля достаточна, даже если Sentry видит другая копия SDK', () => {
    mocks.isInitialized.mockReturnValue(false)
    Reflect.set(globalThis, Symbol.for('@mttzzz/nuxt-sentry:server-instrumented'), true)
    expect(() => {
      captureErrorsPlugin(makeNitroApp() as unknown as PluginArg)
    }).not.toThrow()
  })

  it('сборка init не обещала (dev) → без init плагин спокойно ставит хук', () => {
    mocks.config.instrumentInjected = false
    mocks.isInitialized.mockReturnValue(false)
    const app = makeNitroApp()
    expect(() => {
      captureErrorsPlugin(app as unknown as PluginArg)
    }).not.toThrow()
    expect(app.names()).toEqual(['error'])
  })
})

describe('plugin-user-context (Nitro 3)', () => {
  beforeEach(() => {
    mocks.setUser.mockClear()
  })

  it('хуки request и response (в Nitro 3 нет afterResponse)', () => {
    const app = makeNitroApp()
    userContextPlugin(app as unknown as PluginArg)
    expect(app.names()).toEqual(['request', 'response'])
  })

  it('request: пользователь из event.context.user + IP из X-Forwarded-For', () => {
    const app = makeNitroApp()
    userContextPlugin(app as unknown as PluginArg)
    app.call(
      'request',
      requestEvent(
        { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' },
        { id: 'u1', email: 'u1@example.com', name: 'User One' },
      ),
    )
    expect(mocks.setUser).toHaveBeenCalledWith({
      id: 'u1',
      email: 'u1@example.com',
      username: 'User One',
      ip_address: '203.0.113.9',
    })
  })

  it('request без пользователя: только ip_address анонима; без пользователя и IP — setUser не зовётся', () => {
    const app = makeNitroApp()
    userContextPlugin(app as unknown as PluginArg)

    app.call('request', requestEvent({ 'x-forwarded-for': '198.51.100.4' }))
    expect(mocks.setUser).toHaveBeenLastCalledWith({ ip_address: '198.51.100.4' })

    mocks.setUser.mockClear()
    app.call('request', requestEvent({}))
    expect(mocks.setUser).not.toHaveBeenCalled()
  })

  it('response: scope чистится, между запросами пользователь не утекает', () => {
    const app = makeNitroApp()
    userContextPlugin(app as unknown as PluginArg)
    app.call('response')
    expect(mocks.setUser).toHaveBeenCalledWith(null)
  })
})
