import { beforeEach, describe, expect, it, vi } from 'vitest'

/* SDK подменён: проверяем проводку браузерного логгера — что и в каком порядке он зовёт. Настоящий SDK на настоящей
   console-инструментации — client-logger-sdk.test.ts. */
const sdk = vi.hoisted(() => {
  const captureMessage = vi.fn<(title: string, level: string, hint: unknown) => void>()
  return {
    captureMessage,
    captureException: vi.fn<(error: unknown, hint: unknown) => void>(),
    addBreadcrumb: vi.fn<(breadcrumb: unknown) => void>(),
    getCurrentScope: vi.fn(() => ({ captureMessage })),
    isEnabled: vi.fn(() => true),
  }
})
vi.mock('@sentry/vue', () => sdk)

const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

const { createLogger } = await import('../../src/runtime/utils/client-logger')

describe('client createLogger (issues-first: issue заводит сам логгер)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sdk.isEnabled.mockReturnValue(true)
  })

  it('error без Error: крошка, captureMessage с причиной в заголовке без fingerprint, затем строка в console.error', () => {
    const args = [{ error: 'Failed to fetch', url: '/api/upload/42' }]

    createLogger('media-upload').error('Не удалось загрузить файл', ...args)

    expect(sdk.captureException).not.toHaveBeenCalled()
    expect(sdk.captureMessage).toHaveBeenCalledTimes(1)
    const [title, level, hint] = sdk.captureMessage.mock.calls[0] ?? []
    expect(title).toBe('[media-upload] Не удалось загрузить файл: Failed to fetch')
    expect(level).toBe('error')
    /* Группировка — по стеку места вызова: fingerprint нет, стек — синтетическое исключение без кадров логгера. */
    const { syntheticException, ...rest } = hint as { syntheticException: unknown }
    expect(syntheticException).toBeInstanceOf(Error)
    expect(rest).toEqual({
      captureContext: {
        level: 'error',
        tags: { source: 'media-upload' },
        extra: { message: 'Не удалось загрузить файл', args },
      },
    })
    expect(sdk.addBreadcrumb).toHaveBeenCalledWith({
      category: 'console',
      message: '[media-upload] Не удалось загрузить файл: Failed to fetch',
      level: 'error',
      data: { arguments: ['[media-upload]', 'Не удалось загрузить файл', ...args], logger: 'console' },
    })
    /* Строка в консоль — как до 0.17.0: [tag] первым, затем сообщение и аргументы. */
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1)
    expect(consoleErrorSpy).toHaveBeenCalledWith('[media-upload]', 'Не удалось загрузить файл', ...args)

    const order = [sdk.addBreadcrumb, sdk.captureMessage, consoleErrorSpy].map((fn) => fn.mock.invocationCallOrder[0])
    expect(order).toEqual(order.toSorted((a, b) => (a ?? 0) - (b ?? 0)))
  })

  it('error с Error: captureException с настоящим стеком, captureMessage не зовётся', () => {
    const err = new Error('boom')

    createLogger('profile').error('загрузка не удалась', err)

    expect(sdk.captureMessage).not.toHaveBeenCalled()
    expect(sdk.captureException).toHaveBeenCalledTimes(1)
    expect(sdk.captureException).toHaveBeenCalledWith(err, {
      level: 'error',
      tags: { source: 'profile' },
      extra: { logger: '[profile] загрузка не удалась', args: [err] },
    })
    expect(consoleErrorSpy).toHaveBeenCalledWith('[profile]', 'загрузка не удалась', err)
  })

  it('warn: уровень warning, строка в console.warn', () => {
    createLogger('search').warn('rate limited', { retry: 3 })

    expect(sdk.captureMessage).toHaveBeenCalledTimes(1)
    expect(sdk.captureMessage.mock.calls[0]?.[1]).toBe('warning')
    expect(consoleWarnSpy).toHaveBeenCalledWith('[search]', 'rate limited', { retry: 3 })
    expect(consoleErrorSpy).not.toHaveBeenCalled()
  })

  it('SDK выключен (localhost, dev, disabledRoutes): события и крошки нет, строка в консоль уходит', () => {
    sdk.isEnabled.mockReturnValue(false)

    createLogger('off').error('failed', { error: 'x' })
    createLogger('off').warn('degraded', new Error('soft'))

    expect(sdk.captureMessage).not.toHaveBeenCalled()
    expect(sdk.captureException).not.toHaveBeenCalled()
    expect(sdk.addBreadcrumb).not.toHaveBeenCalled()
    expect(consoleErrorSpy).toHaveBeenCalledWith('[off]', 'failed', { error: 'x' })
    expect(consoleWarnSpy).toHaveBeenCalledWith('[off]', 'degraded', new Error('soft'))
  })

  it('стек события начинается с вызывающего, а не с кадров логгера', () => {
    const logger = createLogger('stack')

    function applicationCode(): void {
      logger.warn('что-то пошло не так')
    }
    applicationCode()

    const hint = sdk.captureMessage.mock.calls[0]?.[2] as { syntheticException?: Error }
    const stack = hint.syntheticException?.stack ?? ''
    expect(stack).toContain('applicationCode')
    expect(stack).not.toContain('emit')
    expect(stack).not.toContain('buildLoggerReport')
  })

  it("cache: createLogger('foo') возвращает один и тот же инстанс", () => {
    expect(createLogger('foo')).toBe(createLogger('foo'))
  })
})
