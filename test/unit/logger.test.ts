import { describe, expect, it, vi } from 'vitest'

import { createLogger, createLoggerWithSink, type LoggerSink } from '../../src/runtime/utils/logger'

function makeSink(overrides: Partial<LoggerSink> = {}): LoggerSink {
  return {
    isProduction: false,
    output: vi.fn<LoggerSink['output']>(),
    capture: vi.fn<LoggerSink['capture']>(),
    addBreadcrumb: vi.fn<LoggerSink['addBreadcrumb']>(),
    ...overrides,
  }
}

describe('createLoggerWithSink', () => {
  describe('debug', () => {
    it('output в dev, тишина в prod', () => {
      const dev = makeSink({ isProduction: false })
      createLoggerWithSink('t', dev).debug('hi', 1)
      expect(dev.output).toHaveBeenCalledWith('debug', 't', 'hi', [1])

      const prod = makeSink({ isProduction: true })
      createLoggerWithSink('t', prod).debug('hi')
      expect(prod.output).not.toHaveBeenCalled()
      expect(prod.capture).not.toHaveBeenCalled()
      expect(prod.addBreadcrumb).not.toHaveBeenCalled()
    })
  })

  describe('info', () => {
    it('output всегда + breadcrumb(level=info) в prod, без события', () => {
      const sink = makeSink({ isProduction: true })
      createLoggerWithSink('amo', sink).info('synced', { count: 5 })
      expect(sink.output).toHaveBeenCalledWith('info', 'amo', 'synced', [{ count: 5 }])
      expect(sink.addBreadcrumb).toHaveBeenCalledWith({
        category: 'amo',
        message: 'synced',
        level: 'info',
        data: { args: [{ count: 5 }] },
      })
      expect(sink.capture).not.toHaveBeenCalled()
    })

    it('в dev — только output, ни крошки, ни события', () => {
      const sink = makeSink({ isProduction: false })
      createLoggerWithSink('amo', sink).info('synced')
      expect(sink.output).toHaveBeenCalledWith('info', 'amo', 'synced', [])
      expect(sink.addBreadcrumb).not.toHaveBeenCalled()
      expect(sink.capture).not.toHaveBeenCalled()
    })
  })

  describe('warn', () => {
    it('prod: одно событие со своим заголовком, затем строка в консоль; логгер сам крошек не кладёт', () => {
      const sink = makeSink({ isProduction: true })
      const args = [{ attempt: 2, error: 'ECONNREFUSED 10.0.0.1:6379' }]

      createLoggerWithSink('redis', sink).warn('connection refused', ...args)

      expect(sink.capture).toHaveBeenCalledTimes(1)
      expect(sink.capture).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'warning',
          tag: 'redis',
          message: 'connection refused',
          args,
          title: '[redis] connection refused: ECONNREFUSED 10.0.0.1:6379',
          error: undefined,
        }),
      )
      /* Группировка — по стеку места вызова: fingerprint у отчёта нет. */
      expect(vi.mocked(sink.capture).mock.calls[0]?.[0]).not.toHaveProperty('fingerprint')
      expect(sink.output).toHaveBeenCalledTimes(1)
      expect(sink.output).toHaveBeenCalledWith('warn', 'redis', 'connection refused', args)
      /* Крошку для warn/error кладёт sink.capture вместе с событием (sendLoggerReport). */
      expect(sink.addBreadcrumb).not.toHaveBeenCalled()
      expect(vi.mocked(sink.capture).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(sink.output).mock.invocationCallOrder[0] ?? 0,
      )
    })

    it('dev: только output — ни события, ни крошки', () => {
      const sink = makeSink({ isProduction: false })
      createLoggerWithSink('redis', sink).warn('x')
      expect(sink.output).toHaveBeenCalledWith('warn', 'redis', 'x', [])
      expect(sink.capture).not.toHaveBeenCalled()
      expect(sink.addBreadcrumb).not.toHaveBeenCalled()
    })
  })

  describe('error', () => {
    it('prod, Error в аргументах: отчёт несёт этот Error (уйдёт captureException), синтетического стека нет', () => {
      const sink = makeSink({ isProduction: true })
      const err = new Error('boom')
      createLoggerWithSink('worker', sink).error('failed', err)

      expect(sink.capture).toHaveBeenCalledTimes(1)
      const [report] = vi.mocked(sink.capture).mock.calls[0] ?? []
      expect(report?.error).toBe(err)
      expect(report?.syntheticException).toBeUndefined()
      expect(report).toMatchObject({ level: 'error', tag: 'worker', message: 'failed', args: [err] })
      expect(sink.output).toHaveBeenCalledWith('error', 'worker', 'failed', [err])
    })

    it('prod, без Error: стек отчёта начинается с вызывающего, а не с кадров логгера', () => {
      const sink = makeSink({ isProduction: true })
      const logger = createLoggerWithSink('worker', sink)

      function applicationCode(): void {
        logger.error('failed', { error: 'text' })
      }
      applicationCode()

      const [report] = vi.mocked(sink.capture).mock.calls[0] ?? []
      const stack = report?.syntheticException?.stack ?? ''
      expect(stack).toContain('applicationCode')
      expect(stack).not.toContain('problem')
      expect(stack).not.toContain('createLoggerWithSink')
    })

    it('методы работают без привязки к объекту: const { error } = logger', () => {
      const sink = makeSink({ isProduction: true })
      const { error, warn } = createLoggerWithSink('worker', sink)

      error('a')
      warn('b')

      expect(sink.capture).toHaveBeenCalledTimes(2)
      expect(sink.output).toHaveBeenCalledTimes(2)
    })

    it('dev: только output', () => {
      const sink = makeSink({ isProduction: false })
      createLoggerWithSink('worker', sink).error('msg', new Error('x'))
      expect(sink.output).toHaveBeenCalledWith('error', 'worker', 'msg', [new Error('x')])
      expect(sink.capture).not.toHaveBeenCalled()
      expect(sink.addBreadcrumb).not.toHaveBeenCalled()
    })

    it('каждый вызов — ровно одно событие и одна строка', () => {
      const sink = makeSink({ isProduction: true })
      const logger = createLoggerWithSink('worker', sink)
      logger.error('a')
      logger.warn('b')
      logger.error('c', new Error('c'))
      expect(sink.capture).toHaveBeenCalledTimes(3)
      expect(sink.output).toHaveBeenCalledTimes(3)
    })
  })
})

describe('createLogger cache', () => {
  it('один инстанс на тег', () => {
    expect(createLogger('cache-test')).toBe(createLogger('cache-test'))
  })
})
