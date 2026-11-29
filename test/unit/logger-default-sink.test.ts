import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { installCaptureClient } from './helpers/capture-client'

/*
 * Серверный логгер с боевым sink'ом (createLogger) в production. SDK сервера подменён: проверяем проводку — что и как
 * логгер зовёт у Sentry. Настоящие — console-инструментация SDK (captureConsoleIntegration + console-крошки на
 * реальном клиенте) и consoleSandbox из @sentry/core: именно на них держится «ни одного второго issue по строке логгера».
 */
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
vi.mock('@sentry/bun', () => sdk)

/* Значение isProduction читается при загрузке модуля логгера. */
vi.stubEnv('NODE_ENV', 'production')

/* Спаи ДО инструментации: SDK запомнит их как «оригинальные» console-методы (см. helpers/capture-client.ts). */
const consoleSpies = {
  error: vi.spyOn(console, 'error').mockImplementation(() => {}),
  warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
  info: vi.spyOn(console, 'info').mockImplementation(() => {}),
  debug: vi.spyOn(console, 'debug').mockImplementation(() => {}),
}
const client = installCaptureClient()

/* Динамический импорт: isProduction читается при загрузке модуля, а окружение и спаи нужны ДО неё (статический
   import поднимается выше vi.stubEnv). */
const { createLogger } = await import('../../src/runtime/utils/logger')

const WORKER = '6f1c2a8e-3b7d-4c11-9a52-0e4f8d2b7c13'

beforeEach(() => {
  vi.clearAllMocks()
  sdk.isEnabled.mockReturnValue(true)
})

afterAll(async () => {
  await client.dispose()
  vi.unstubAllEnvs()
})

describe('createLogger (production): боевой sink', () => {
  it('error без Error: одно событие с причиной в заголовке; строка в консоль — как до 0.17.0', async () => {
    const args = { error: `server shutting down (Queue: emails.send, Worker: ${WORKER})`, suppressed: 0 }

    createLogger('jobs').error('pg-boss: error', args)

    expect(sdk.captureException).not.toHaveBeenCalled()
    expect(sdk.captureMessage).toHaveBeenCalledTimes(1)
    const [title, level, hint] = sdk.captureMessage.mock.calls[0] ?? []
    expect(title).toBe('[jobs] pg-boss: error: server shutting down (Queue: emails.send, Worker: <uuid>)')
    expect(level).toBe('error')
    /* Группировка — по стеку места вызова: fingerprint нет, стек — синтетическое исключение без кадров логгера. */
    const { syntheticException, ...rest } = hint as { syntheticException: unknown }
    expect(syntheticException).toBeInstanceOf(Error)
    expect(rest).toEqual({
      captureContext: {
        level: 'error',
        tags: { source: 'jobs' },
        extra: { message: 'pg-boss: error', args: [args] },
      },
    })
    /* Побайтово та же строка: [tag] первым, затем сообщение, затем аргументы. */
    expect(consoleSpies.error).toHaveBeenCalledTimes(1)
    expect(consoleSpies.error).toHaveBeenCalledWith('[jobs]', 'pg-boss: error', args)
    expect(await client.drain()).toEqual([])
  })

  it('warn: уровень warning, строка уходит в console.warn', () => {
    createLogger('amo-engine').warn('Команда amo.update (#12345) упала', { id: 12345 })

    expect(sdk.captureMessage).toHaveBeenCalledTimes(1)
    expect(sdk.captureMessage.mock.calls[0]?.[1]).toBe('warning')
    expect(consoleSpies.warn).toHaveBeenCalledTimes(1)
    expect(consoleSpies.warn).toHaveBeenCalledWith('[amo-engine]', 'Команда amo.update (#12345) упала', { id: 12345 })
    expect(consoleSpies.error).not.toHaveBeenCalled()
  })

  it('Error в аргументах: captureException, captureMessage не зовётся', async () => {
    const error = new TypeError('boom')

    createLogger('worker').error('Task failed', error)

    expect(sdk.captureMessage).not.toHaveBeenCalled()
    expect(sdk.captureException).toHaveBeenCalledTimes(1)
    expect(sdk.captureException).toHaveBeenCalledWith(error, {
      level: 'error',
      tags: { source: 'worker' },
      extra: { logger: '[worker] Task failed', args: [error] },
    })
    expect(consoleSpies.error).toHaveBeenCalledWith('[worker]', 'Task failed', error)
    expect(await client.drain()).toEqual([])
  })

  it('крошка: одна на вызов, заголовок вместо String() от аргументов', () => {
    createLogger('jobs').error('pg-boss: error', { error: 'server shutting down' })

    expect(sdk.addBreadcrumb).toHaveBeenCalledTimes(1)
    expect(sdk.addBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'console',
        message: '[jobs] pg-boss: error: server shutting down',
        level: 'error',
      }),
    )
  })

  it('SDK выключен: события и крошки нет, строка в консоль всё равно уходит', () => {
    sdk.isEnabled.mockReturnValue(false)

    createLogger('jobs').error('pg-boss: error', { error: 'x' })
    createLogger('jobs').warn('degraded', new Error('soft'))

    expect(sdk.captureMessage).not.toHaveBeenCalled()
    expect(sdk.captureException).not.toHaveBeenCalled()
    expect(sdk.addBreadcrumb).not.toHaveBeenCalled()
    expect(consoleSpies.error).toHaveBeenCalledTimes(1)
    expect(consoleSpies.warn).toHaveBeenCalledTimes(1)
  })

  it('console-инструментация SDK не видит строки логгера: captureConsole не заводит второй issue, а чужой console — заводит', async () => {
    createLogger('jobs').error('pg-boss: error', { error: 'x' })
    createLogger('jobs').warn('degraded', new Error('soft'))
    expect(await client.drain()).toEqual([])

    /* Контроль: инструментация жива, и не заводящая события проверка выше — не вхолостую. */
    // oxlint-disable-next-line no-console -- Контроль канала захвата консоли
    console.error('[third-party] raw console call')
    const events = await client.drain()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ logger: 'console', level: 'error' })
    expect(events[0]?.exception?.values?.[0]).toMatchObject({
      type: 'console.error',
      value: '[third-party] raw console call',
    })
  })

  /* oxlint-disable no-console -- Тест сверяет сами методы console до и после записи логгера */
  it('после записи console-методы — снова обёртки SDK: чужой console по-прежнему инструментирован', () => {
    const before = { error: console.error, warn: console.warn }

    createLogger('jobs').error('a')
    createLogger('jobs').warn('b')

    expect(console.error).toBe(before.error)
    expect(console.warn).toBe(before.warn)
  })
  /* oxlint-enable no-console */

  it('info и debug без изменений: info — console + крошка категории тега, debug в prod молчит', () => {
    const logger = createLogger('t')

    logger.info('x', 1)
    logger.debug('hidden')

    expect(consoleSpies.info).toHaveBeenCalledTimes(1)
    expect(consoleSpies.info).toHaveBeenCalledWith('[t]', 'x', 1)
    expect(consoleSpies.debug).not.toHaveBeenCalled()
    expect(sdk.addBreadcrumb).toHaveBeenCalledWith({ category: 't', message: 'x', level: 'info', data: { args: [1] } })
    expect(sdk.captureMessage).not.toHaveBeenCalled()
    expect(sdk.captureException).not.toHaveBeenCalled()
  })
})
