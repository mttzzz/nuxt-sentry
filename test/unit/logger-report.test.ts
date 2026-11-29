import { describe, expect, it, vi } from 'vitest'

import {
  buildLoggerReport,
  loggerTitle,
  sendLoggerReport,
  type LoggerReport,
  type ReportingSdk,
} from '../../src/runtime/utils/logger-report'

const WORKER = '6f1c2a8e-3b7d-4c11-9a52-0e4f8d2b7c13'

describe('loggerTitle: причина в заголовке', () => {
  it('без причины заголовок — `[tag] message` как есть', () => {
    expect(loggerTitle('amo', 'synced', [])).toBe('[amo] synced')
    expect(loggerTitle('amo', 'synced', ['текст', 42, null, undefined, [1, 2]])).toBe('[amo] synced')
    expect(loggerTitle('amo', 'synced', [{ attempt: 2, status: 'ok' }])).toBe('[amo] synced')
  })

  it('аргумент Error: причина — его message', () => {
    expect(loggerTitle('worker', 'failed', [new Error('boom')])).toBe('[worker] failed: boom')
    expect(loggerTitle('worker', 'failed', [new RangeError('out of range')])).toBe('[worker] failed: out of range')
  })

  /* Тексты — настоящие, из VictoriaLogs 29.11.2026: pg-boss на Bun.SQL шлёт error обычным объектом, kit превращает
   * его в текст и зовёт logger.error('pg-boss: error', { error: text, suppressed }). */
  it.each([
    [
      `server shutting down (Queue: render.pdf, Worker: ${WORKER})`,
      'server shutting down (Queue: render.pdf, Worker: <uuid>)',
    ],
    ['server shutting down', 'server shutting down'],
    [
      `Connection closed (Queue: billing.record-generation-error, Worker: ${WORKER})`,
      'Connection closed (Queue: billing.record-generation-error, Worker: <uuid>)',
    ],
    [
      `Failed to connect (Queue: emails.send, Worker: ${WORKER})`,
      'Failed to connect (Queue: emails.send, Worker: <uuid>)',
    ],
  ])('поле error объекта (строка) %#: причина без UUID', (text, cause) => {
    expect(loggerTitle('jobs', 'pg-boss: error', [{ error: text, suppressed: 0 }])).toBe(
      `[jobs] pg-boss: error: ${cause}`,
    )
  })

  it('пример из решения: `[jobs] pg-boss: error: server shutting down (Queue: emails.send, Worker: <uuid>)`', () => {
    const error = `server shutting down (Queue: emails.send, Worker: ${WORKER})`
    expect(loggerTitle('jobs', 'pg-boss: error', [{ error }])).toBe(
      '[jobs] pg-boss: error: server shutting down (Queue: emails.send, Worker: <uuid>)',
    )
  })

  it('поле error объекта — Error, объект или экземпляр класса с message: причина — его message', () => {
    class Failure {
      message = 'class instance message'
    }
    expect(loggerTitle('amo-engine', 'Источник files упал (http)', [{ error: new Error('upstream 502') }])).toBe(
      '[amo-engine] Источник files упал (http): upstream 502',
    )
    expect(loggerTitle('amo-engine', 'упал', [{ error: { message: 'plain object message', code: 'E1' } }])).toBe(
      '[amo-engine] упал: plain object message',
    )
    expect(loggerTitle('amo-engine', 'упал', [{ error: new Failure() }])).toBe(
      '[amo-engine] упал: class instance message',
    )
  })

  it.each([
    ['число', 500],
    ['null', null],
    ['undefined', undefined],
    ['пустая строка', ''],
    ['строка из пробелов и переноса', '   \n  '],
    ['объект без message', { code: 'E1' }],
    ['объект с message не строкой', { message: 42 }],
    ['boolean', true],
    ['массив', [1]],
  ])('поле error — %s: причиной не считается', (_label, error) => {
    expect(loggerTitle('t', 'm', [{ error }])).toBe('[t] m')
  })

  it('смотрится только ПЕРВЫЙ обычный объект среди аргументов: у него нет error — причины нет', () => {
    expect(loggerTitle('t', 'm', [{ attempt: 2 }, { error: 'later' }])).toBe('[t] m')
    expect(loggerTitle('t', 'm', [{ error: 500 }, { error: 'second' }])).toBe('[t] m')
    expect(loggerTitle('t', 'm', ['text', 7, { error: 'first object' }, { error: 'second object' }])).toBe(
      '[t] m: first object',
    )
  })

  it('Error в аргументах сильнее поля error объекта, даже если стоит после него', () => {
    expect(loggerTitle('t', 'm', [{ error: 'from object' }, new Error('real error')])).toBe('[t] m: real error')
  })

  it('экземпляры классов, Map и массивы объектом-носителем не считаются: их поле error не читается', () => {
    class Holder {
      error = 'class field'
    }
    const reads = vi.fn(() => 'getter value')
    class WithGetter {
      get error(): string {
        return reads()
      }
    }
    expect(loggerTitle('t', 'm', [new Holder()])).toBe('[t] m')
    expect(loggerTitle('t', 'm', [new WithGetter()])).toBe('[t] m')
    expect(reads).not.toHaveBeenCalled()
    expect(loggerTitle('t', 'm', [new Map([['error', 'x']]), [{ error: 'in array' }]])).toBe('[t] m')
    expect(loggerTitle('t', 'm', [Object.assign(Object.create(null) as object, { error: 'null prototype' })])).toBe(
      '[t] m: null prototype',
    )
  })

  describe('причина: одна строка', () => {
    it('только первая строка: стек Error и хвост сообщения не попадают в заголовок', () => {
      const error = new Error('first line\nsecond line\n    at foo (/app/a.js:1:1)')
      expect(loggerTitle('t', 'm', [error])).toBe('[t] m: first line')
      expect(loggerTitle('t', 'm', [{ error: 'Error: boom\r\n    at foo (/app/a.js:1:1)' }])).toBe('[t] m: Error: boom')
    })

    it('ведущие пробелы и пустые строки отбрасываются, внутренние пробелы схлопываются', () => {
      expect(loggerTitle('t', 'm', [{ error: '\n\n  server   shutting\tdown  \nignored' }])).toBe(
        '[t] m: server shutting down',
      )
    })

    it('UUID любого регистра заменяется на <uuid>, в том числе несколько в одной строке', () => {
      const text = `Worker ${WORKER.toUpperCase()} and ${WORKER}`
      expect(loggerTitle('t', 'm', [{ error: text }])).toBe('[t] m: Worker <uuid> and <uuid>')
    })

    it('длина причины — не больше 120 знаков, обрезанная причина кончается на «…»', () => {
      const long = `${'x'.repeat(300)} tail`
      const title = loggerTitle('t', 'm', [{ error: long }])
      const cause = title.slice('[t] m: '.length)
      expect(cause).toHaveLength(120)
      expect(cause).toBe(`${'x'.repeat(119)}…`)
    })

    it('ровно 120 знаков остаются как есть, 121 — режутся', () => {
      expect(loggerTitle('t', 'm', [{ error: 'y'.repeat(120) }])).toBe(`[t] m: ${'y'.repeat(120)}`)
      expect(loggerTitle('t', 'm', [{ error: 'y'.repeat(121) }])).toBe(`[t] m: ${'y'.repeat(119)}…`)
    })

    it('длина считается после маски: UUID (36 знаков) в 6 знаков укладывается в предел', () => {
      const text = `${'z'.repeat(100)} ${WORKER}`
      expect(loggerTitle('t', 'm', [{ error: text }])).toBe(`[t] m: ${'z'.repeat(100)} <uuid>`)
    })

    it('обрезка не рвёт суррогатную пару: заголовок остаётся валидной юникод-строкой', () => {
      const text = `${'a'.repeat(118)}😀 хвост`
      const title = loggerTitle('t', 'm', [{ error: text }])
      expect(() => encodeURIComponent(title)).not.toThrow()
      expect(title.endsWith('…')).toBe(true)
      expect(title.slice('[t] m: '.length).length).toBeLessThanOrEqual(120)
    })
  })

  it('само сообщение — как написал разработчик, без масок: id и UUID в нём остаются', () => {
    expect(loggerTitle('easy2', 'Команда amo.update (#12345) упала', [])).toBe(
      '[easy2] Команда amo.update (#12345) упала',
    )
    expect(loggerTitle('t', `job ${WORKER} failed`, [{ error: 'x' }])).toBe(`[t] job ${WORKER} failed: x`)
  })

  describe('логгер не роняет вызывающего: чужие аргументы читаются без исключений', () => {
    it('геттер error, бросающий при чтении, — причины нет', () => {
      const hostile = {
        get error(): string {
          throw new Error('getter must not break logging')
        },
      }
      expect(loggerTitle('t', 'm', [hostile])).toBe('[t] m')
    })

    it('геттер message у объекта в поле error, бросающий при чтении, — причины нет', () => {
      const hostile = {
        error: {
          get message(): string {
            throw new Error('getter must not break logging')
          },
        },
      }
      expect(loggerTitle('t', 'm', [hostile])).toBe('[t] m')
    })

    it('Proxy, бросающий на getPrototypeOf, и отозванный Proxy — ни исключения, ни причины', () => {
      const throwing = new Proxy(
        {},
        {
          getPrototypeOf() {
            throw new Error('trap')
          },
        },
      )
      const { proxy: revoked, revoke } = Proxy.revocable({}, {})
      revoke()
      expect(loggerTitle('t', 'm', [throwing])).toBe('[t] m')
      expect(loggerTitle('t', 'm', [revoked])).toBe('[t] m')
      expect(() => buildLoggerReport('error', 't', 'm', [throwing, revoked], logSite)).not.toThrow()
    })
  })
})

/* Вызов логгера из места, которое различимо в стеке по имени функции. Вызовы не хвостовые (результат идёт в
 * переменную): на JavaScriptCore хвостовой вызов убрал бы кадр функции из стека. */
function siteOne(): LoggerReport {
  const report = reportFromCaller([])
  return report
}

function siteTwo(): LoggerReport {
  const report = reportFromCaller([])
  return report
}

function siteWithCause(cause: string): LoggerReport {
  const report = reportFromCaller([{ error: cause }])
  return report
}

describe('группировка — по стеку места вызова: fingerprint не задаётся', () => {
  it('отчёт не несёт fingerprint ни с Error, ни без него', () => {
    expect(buildLoggerReport('warn', 'jobs', 'pg-boss: error', [{ error: 'x' }], logSite)).not.toHaveProperty(
      'fingerprint',
    )
    expect(buildLoggerReport('error', 'jobs', 'm', [new Error('x')], logSite)).not.toHaveProperty('fingerprint')
  })

  it('одно сообщение из двух мест вызова: заголовок один, стеки разные — Sentry разведёт их по issue', () => {
    const one = siteOne()
    const two = siteTwo()

    expect(one.title).toBe(two.title)
    expect(one.syntheticException?.stack).toContain('siteOne')
    expect(one.syntheticException?.stack).not.toContain('siteTwo')
    expect(two.syntheticException?.stack).toContain('siteTwo')
    expect(two.syntheticException?.stack).not.toContain('siteOne')
    expect(one.syntheticException?.stack).not.toBe(two.syntheticException?.stack)
  })

  it('одно место вызова с разными причинами: заголовки разные, стек тот же — это одна issue', () => {
    const [first, second] = ['server shutting down', 'Connection closed'].map((cause) => siteWithCause(cause))

    expect(first?.title).toBe('[jobs] message: server shutting down')
    expect(second?.title).toBe('[jobs] message: Connection closed')
    expect(first?.syntheticException?.stack).toContain('siteWithCause')
    expect(first?.syntheticException?.stack).toBe(second?.syntheticException?.stack)
  })
})

/* Место вызова: стек отчёта обрезается по эту функцию. */
function logSite(): void {}

/* Цепочка из двух функций, как у логгера: `reportFromCaller` — обвязка (warn/error логгера), `userCode` — вызывающий.
 * Вызовы не хвостовые (результат идёт в переменную): на JavaScriptCore хвостовой вызов убрал бы кадр функции, и
 * обрезать стек стало бы не по чему. */
function reportFromCaller(args: unknown[]): LoggerReport {
  const report = buildLoggerReport('warn', 'jobs', 'message', args, reportFromCaller)
  return report
}

function userCode(args: unknown[]): LoggerReport {
  const report = reportFromCaller(args)
  return report
}

describe('buildLoggerReport', () => {
  it('warn → warning, error → error; остальные поля как у логгера', () => {
    const warn = buildLoggerReport('warn', 'jobs', 'm', [1], logSite)
    expect(warn).toMatchObject({ level: 'warning', tag: 'jobs', message: 'm', args: [1], title: '[jobs] m' })
    expect(buildLoggerReport('error', 'jobs', 'm', [], logSite).level).toBe('error')
  })

  it('Error среди аргументов — первый из них; синтетический стек такому отчёту не нужен', () => {
    const first = new Error('first')
    const report = buildLoggerReport('error', 'jobs', 'm', [{ a: 1 }, first, new Error('second')], logSite)
    expect(report.error).toBe(first)
    expect(report.syntheticException).toBeUndefined()
  })

  it('без Error стек начинается с вызывающего: кадры обвязки логгера отброшены', () => {
    const { error, syntheticException } = userCode([{ error: 'text' }])
    expect(error).toBeUndefined()
    const stack = syntheticException?.stack ?? ''
    expect(stack).toContain('userCode')
    expect(stack).not.toContain('reportFromCaller')
    expect(stack).not.toContain('buildLoggerReport')
    expect(stack).not.toContain('stackFrom')
  })

  it('движок без Error.captureStackTrace (Firefox): стек целиком — событие не остаётся без кадров', () => {
    const descriptor = Reflect.getOwnPropertyDescriptor(Error, 'captureStackTrace')
    Object.defineProperty(Error, 'captureStackTrace', { value: undefined, configurable: true, writable: true })
    try {
      const { syntheticException } = userCode([])
      expect(syntheticException?.stack).toContain('userCode')
      expect(syntheticException?.stack).toContain('buildLoggerReport')
    } finally {
      Object.defineProperty(Error, 'captureStackTrace', descriptor ?? { value: undefined, configurable: true })
    }
  })
})

function makeSdk(enabled = true) {
  const calls: string[] = []
  const captureMessage = vi.fn<(message: string, level?: string, hint?: unknown) => string>(() => {
    calls.push('captureMessage')
    return 'event-id'
  })
  const captureException = vi.fn<(exception: unknown, hint?: unknown) => string>(() => {
    calls.push('captureException')
    return 'event-id'
  })
  const addBreadcrumb = vi.fn<(breadcrumb: unknown) => void>(() => {
    calls.push('addBreadcrumb')
  })
  const sdk = {
    captureException,
    getCurrentScope: vi.fn(() => ({ captureMessage })),
    addBreadcrumb,
    isEnabled: vi.fn(() => enabled),
  }
  return { sdk: sdk as unknown as ReportingSdk, calls, captureMessage, captureException, addBreadcrumb }
}

describe('sendLoggerReport', () => {
  it('без Error: captureMessage(заголовок) с тегом source, extra {message, args} и стеком вызывающего, без fingerprint', () => {
    const { sdk, captureMessage, captureException } = makeSdk()
    const args = [{ error: `server shutting down (Queue: emails.send, Worker: ${WORKER})`, suppressed: 0 }]
    const report = userCode(args)

    sendLoggerReport(sdk, report)

    expect(captureException).not.toHaveBeenCalled()
    expect(captureMessage).toHaveBeenCalledTimes(1)
    expect(captureMessage).toHaveBeenCalledWith(
      '[jobs] message: server shutting down (Queue: emails.send, Worker: <uuid>)',
      'warning',
      {
        syntheticException: report.syntheticException,
        captureContext: {
          level: 'warning',
          tags: { source: 'jobs' },
          extra: { message: 'message', args },
        },
      },
    )
    const hint = captureMessage.mock.calls[0]?.[2] as { captureContext: object }
    expect(hint.captureContext).not.toHaveProperty('fingerprint')
  })

  it('с Error: captureException(error) — настоящий стек и группировка по умолчанию: fingerprint не задаётся', () => {
    const { sdk, captureMessage, captureException } = makeSdk()
    const error = new TypeError('boom')
    const report = buildLoggerReport('error', 'worker', 'Task failed', [error, { jobId: 7 }], logSite)

    sendLoggerReport(sdk, report)

    expect(captureMessage).not.toHaveBeenCalled()
    expect(captureException).toHaveBeenCalledTimes(1)
    expect(captureException).toHaveBeenCalledWith(error, {
      level: 'error',
      tags: { source: 'worker' },
      extra: { logger: '[worker] Task failed', args: [error, { jobId: 7 }] },
    })
    expect(captureException.mock.calls[0]?.[1]).not.toHaveProperty('fingerprint')
  })

  it('warn с Error: уровень warning у captureException', () => {
    const { sdk, captureException } = makeSdk()
    const error = new Error('soft failure')

    sendLoggerReport(sdk, buildLoggerReport('warn', 'amo', 'degraded', [error], logSite))

    expect(captureException.mock.calls[0]?.[1]).toMatchObject({ level: 'warning' })
  })

  it('крошка той же формы, что у console-интеграции SDK; сообщение — заголовок, а не String() от аргументов', () => {
    const { sdk, addBreadcrumb } = makeSdk()
    const args = [{ error: 'server shutting down' }]

    sendLoggerReport(sdk, buildLoggerReport('error', 'jobs', 'pg-boss: error', args, logSite))

    expect(addBreadcrumb).toHaveBeenCalledTimes(1)
    expect(addBreadcrumb).toHaveBeenCalledWith({
      category: 'console',
      message: '[jobs] pg-boss: error: server shutting down',
      level: 'error',
      data: { arguments: ['[jobs]', 'pg-boss: error', ...args], logger: 'console' },
    })
  })

  it('warn → крошка уровня warning', () => {
    const { sdk, addBreadcrumb } = makeSdk()

    sendLoggerReport(sdk, buildLoggerReport('warn', 't', 'm', [], logSite))

    expect(addBreadcrumb.mock.calls[0]).toMatchObject([{ level: 'warning' }])
  })

  it('порядок как у SDK: сначала крошка, затем событие', () => {
    const message = makeSdk()
    sendLoggerReport(message.sdk, buildLoggerReport('error', 't', 'm', [], logSite))
    expect(message.calls).toEqual(['addBreadcrumb', 'captureMessage'])

    const exception = makeSdk()
    sendLoggerReport(exception.sdk, buildLoggerReport('error', 't', 'm', [new Error('x')], logSite))
    expect(exception.calls).toEqual(['addBreadcrumb', 'captureException'])
  })

  it('SDK выключен (SENTRY_DISABLED, localhost, dev): ни крошки, ни события', () => {
    const { sdk, calls } = makeSdk(false)

    sendLoggerReport(sdk, buildLoggerReport('error', 't', 'm', [], logSite))
    sendLoggerReport(sdk, buildLoggerReport('error', 't', 'm', [new Error('x')], logSite))

    expect(calls).toEqual([])
  })
})
