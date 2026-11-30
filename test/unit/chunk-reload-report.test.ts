import type { Event } from '@sentry/core'
import { describe, expect, it } from 'vitest'

import {
  CHUNK_REASON_TAG,
  createChunkReloadBlockedReporter,
  isChunkReloadBlockedEvent,
  toChunkReloadBlockedEvent,
  type ChunkEventDetail,
  type ChunkEventReason,
} from '../../src/runtime/utils/chunk-reload-report'
import { buildIgnoreErrors, isIgnoredSentryMessage } from '../../src/runtime/utils/ignore-errors'
import { createSdkSpies } from './helpers/chunk-reload-sdk'
import { createPipeline } from './helpers/sentry-pipeline'

/* Тексты и стек — как у реального сбоя из инцидента ai.pushka.biz 15.10.2026. */
const CHUNK_MESSAGE = 'Failed to fetch dynamically imported module: https://ai.pushka.biz/_nuxt/Dxf3k1.js'
const ROUTER_MESSAGE = 'Couldn\'t resolve component "default" at "/invite/:code()"'

function makeError(message: string, name = 'TypeError'): Error {
  const error = new Error(message)
  error.name = name
  error.stack = `${name}: ${message}\n    at loadChunk (https://ai.pushka.biz/_nuxt/entry.js:1:2)`
  return error
}

const PROBES = ['/_nuxt/builds/latest.json', '/_nuxt/builds/meta/a1.json', '/_nuxt/builds/meta/a2.json']

/* По одному полному detail на каждую причину, которая уходит событием, — ровно то, что шлёт guard. */
const DETAILS: Record<ChunkEventReason, ChunkEventDetail> = {
  'unsupported-browser': { reason: 'unsupported-browser', missing: 'importmap' },
  'circuit-breaker': {
    reason: 'circuit-breaker',
    error: makeError(ROUTER_MESSAGE, 'Error'),
    probes: PROBES,
    buildId: 'b-2',
    attempts: 3,
    windowMs: 60_000,
  },
  cooldown: { reason: 'cooldown', error: makeError(CHUNK_MESSAGE), buildId: 'b-3' },
  'no-build-id': { reason: 'no-build-id', error: makeError(CHUNK_MESSAGE) },
  'retry-failed': { reason: 'retry-failed', kind: 'chunk', error: makeError(CHUNK_MESSAGE) },
}

const REASONS = Object.keys(DETAILS) as ChunkEventReason[]

function errorContext(error: Error) {
  return { name: error.name, message: error.message, stack: error.stack }
}

interface ChunkContext {
  reason?: string
  error?: { name?: string; message: string; stack?: string }
  probes?: string[]
  buildId?: string
  attempts?: number
  windowMs?: number
}

function chunkContext(event: Event): ChunkContext {
  return event.contexts?.chunk as ChunkContext
}

function noBuildIdWith(error: unknown): ChunkEventDetail {
  return { reason: 'no-build-id', error }
}

describe('toChunkReloadBlockedEvent', () => {
  it('unsupported-browser → warning, тег chunk.missing, без сведений об ошибке', () => {
    expect(toChunkReloadBlockedEvent({ reason: 'unsupported-browser', missing: 'importmap' })).toEqual({
      message: 'Браузер без import maps',
      level: 'warning',
      fingerprint: ['chunk-reload-blocked', 'unsupported-browser'],
      tags: { 'chunk.reason': 'unsupported-browser', 'chunk.missing': 'importmap' },
      contexts: { chunk: { reason: 'unsupported-browser' } },
    })
  })

  it('circuit-breaker → error, плюс attempts и windowMs', () => {
    const error = makeError(ROUTER_MESSAGE, 'Error')
    expect(
      toChunkReloadBlockedEvent({
        reason: 'circuit-breaker',
        error,
        probes: PROBES,
        buildId: 'b-2',
        attempts: 3,
        windowMs: 60_000,
      }),
    ).toEqual({
      message: 'Чанк не загрузился, перезагрузки исчерпаны',
      level: 'error',
      fingerprint: ['chunk-reload-blocked', 'circuit-breaker'],
      tags: { 'chunk.reason': 'circuit-breaker', 'chunk.error': ROUTER_MESSAGE },
      contexts: {
        chunk: {
          reason: 'circuit-breaker',
          error: errorContext(error),
          probes: PROBES,
          buildId: 'b-2',
          attempts: 3,
          windowMs: 60_000,
        },
      },
    })
  })

  it('cooldown → error, buildId без проб', () => {
    const error = makeError(CHUNK_MESSAGE)
    expect(toChunkReloadBlockedEvent({ reason: 'cooldown', error, buildId: 'b-3' })).toEqual({
      message: 'Чанк не загрузился сразу после перезагрузки',
      level: 'error',
      fingerprint: ['chunk-reload-blocked', 'cooldown'],
      tags: { 'chunk.reason': 'cooldown', 'chunk.error': CHUNK_MESSAGE },
      contexts: { chunk: { reason: 'cooldown', error: errorContext(error), buildId: 'b-3' } },
    })
  })

  it('no-build-id → error, только ошибка', () => {
    const error = makeError(CHUNK_MESSAGE)
    expect(toChunkReloadBlockedEvent({ reason: 'no-build-id', error })).toEqual({
      message: 'Чанк не загрузился, build-id неизвестен',
      level: 'error',
      fingerprint: ['chunk-reload-blocked', 'no-build-id'],
      tags: { 'chunk.reason': 'no-build-id', 'chunk.error': CHUNK_MESSAGE },
      contexts: { chunk: { reason: 'no-build-id', error: errorContext(error) } },
    })
  })

  it('исходная ошибка — не exception и не cause (её текст матчится ignoreErrors и отчёт бы срезало)', () => {
    const event = toChunkReloadBlockedEvent(noBuildIdWith(makeError(CHUNK_MESSAGE)))

    expect(event.exception).toBeUndefined()
    expect(event.threads).toBeUndefined()
    expect(Object.keys(event).toSorted()).toEqual(['contexts', 'fingerprint', 'level', 'message', 'tags'])
  })

  describe('исходная ошибка', () => {
    it('длинное сообщение: тег — первые 200 символов, текст и стек в контексте — не длиннее 2000', () => {
      const error = makeError('x'.repeat(5000))
      error.stack = `TypeError: ${'s'.repeat(9000)}`

      const event = toChunkReloadBlockedEvent(noBuildIdWith(error))

      expect(event.tags?.['chunk.error']).toBe('x'.repeat(200))
      const { error: summary } = chunkContext(event)
      expect(summary?.message).toBe('x'.repeat(2000))
      expect(summary?.stack).toHaveLength(2000)
    })

    it('обрезка не оставляет половину суррогатной пары (иначе JSON невалиден для сервера)', () => {
      const error = makeError(`${'a'.repeat(199)}😀tail`)

      const tag = toChunkReloadBlockedEvent(noBuildIdWith(error)).tags?.['chunk.error']

      expect(tag).toBe('a'.repeat(199))
      expect(String(tag).isWellFormed()).toBe(true)
    })

    it('перевод строки в сообщении не попадает в тег (значение тега — одна строка)', () => {
      const error = makeError('Failed to fetch\n  dynamically imported\r\nmodule')

      const event = toChunkReloadBlockedEvent(noBuildIdWith(error))

      expect(event.tags?.['chunk.error']).toBe('Failed to fetch dynamically imported module')
      expect(chunkContext(event).error?.message).toBe(error.message)
    })

    it('строка вместо Error: сообщение = строка, без name и stack', () => {
      const event = toChunkReloadBlockedEvent(noBuildIdWith('Importing a module script failed.'))

      expect(event.tags?.['chunk.error']).toBe('Importing a module script failed.')
      expect(chunkContext(event).error).toEqual({ message: 'Importing a module script failed.' })
    })

    it('undefined / null — без тега chunk.error и без error в контексте', () => {
      for (const error of [undefined, null]) {
        const event = toChunkReloadBlockedEvent(noBuildIdWith(error))
        expect(event.tags).toEqual({ 'chunk.reason': 'no-build-id' })
        expect(event.contexts?.chunk).not.toHaveProperty('error')
      }
    })

    it('пустое сообщение: ошибка в контексте есть, пустой тег не создаётся', () => {
      const event = toChunkReloadBlockedEvent(noBuildIdWith(makeError('')))

      expect(event.tags).toEqual({ 'chunk.reason': 'no-build-id' })
      expect(event.contexts?.chunk).toHaveProperty('error')
    })

    it('не-Error значения (объект с message, объект без него, число, циклическая структура) не ломают маппинг', () => {
      const circular: Record<string, unknown> = { code: 1 }
      circular.self = circular
      function tagOf(error: unknown) {
        return toChunkReloadBlockedEvent(noBuildIdWith(error)).tags?.['chunk.error']
      }

      expect(tagOf({ message: 'from event', filename: 'x.js' })).toBe('from event')
      expect(tagOf({ code: 7 })).toBe('{"code":7}')
      expect(tagOf(404)).toBe('404')
      expect(tagOf(circular)).toBe('[object Object]')
    })

    it('объект, чьё чтение свойств бросает: отчёт уходит без сведений об ошибке, а не теряется', () => {
      const hostile = new Proxy(
        {},
        {
          has() {
            throw new Error('revoked')
          },
        },
      )

      const event = toChunkReloadBlockedEvent(noBuildIdWith(hostile))

      expect(event.message).toBe('Чанк не загрузился, build-id неизвестен')
      expect(event.tags).toEqual({ 'chunk.reason': 'no-build-id' })
    })
  })

  it('поля чужой ревизии guard с неверным типом отбрасываются, а не пишутся в контекст как есть', () => {
    const detail = {
      reason: 'circuit-breaker',
      probes: ['/a', 7, null],
      buildId: 42,
      attempts: '3',
      windowMs: Number.NaN,
    } as unknown as ChunkEventDetail

    expect(toChunkReloadBlockedEvent(detail).contexts?.chunk).toEqual({ reason: 'circuit-breaker', probes: ['/a'] })
  })
})

describe('createChunkReloadBlockedReporter', () => {
  const { cooldown } = DETAILS

  it('одно событие на reason за загрузку страницы', () => {
    const sdk = createSdkSpies()
    const report = createChunkReloadBlockedReporter(sdk)

    report(cooldown)
    report({ ...cooldown, buildId: 'другой' })
    report(cooldown)

    expect(sdk.captureEvent).toHaveBeenCalledTimes(1)
    expect(sdk.captureEvent).toHaveBeenCalledWith(toChunkReloadBlockedEvent(cooldown))
  })

  it.each(['unsupported-browser', 'circuit-breaker', 'cooldown', 'no-build-id'] as const)(
    '%s уходит событием через captureEvent, breadcrumb не пишется',
    (reason) => {
      const sdk = createSdkSpies()

      createChunkReloadBlockedReporter(sdk)(DETAILS[reason])

      expect(sdk.captureEvent).toHaveBeenCalledTimes(1)
      expect(sdk.captureEvent).toHaveBeenCalledWith(toChunkReloadBlockedEvent(DETAILS[reason]))
      expect(sdk.addBreadcrumb).not.toHaveBeenCalled()
    },
  )

  it('разные reason — разные события', () => {
    const sdk = createSdkSpies()
    const report = createChunkReloadBlockedReporter(sdk)

    report(DETAILS['circuit-breaker'])
    report(cooldown)
    report(DETAILS['no-build-id'])
    report(cooldown)

    expect(sdk.captureEvent.mock.calls.map(([event]) => event.tags?.[CHUNK_REASON_TAG])).toEqual([
      'circuit-breaker',
      'cooldown',
      'no-build-id',
    ])
  })

  it('дедуп у каждого репортёра свой (новая загрузка страницы — новый счёт)', () => {
    const first = createSdkSpies()
    const second = createSdkSpies()

    createChunkReloadBlockedReporter(first)(cooldown)
    createChunkReloadBlockedReporter(second)(cooldown)

    expect(first.captureEvent).toHaveBeenCalledTimes(1)
    expect(second.captureEvent).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['строка', 'not-stale'],
    ['пустой объект', {}],
    ['неизвестный reason', { reason: 'brand-new-reason' }],
    ['reason не строка', { reason: 42 }],
    ['reason из прототипа Object', { reason: 'constructor' }],
  ])('невалидный detail (%s) молча игнорируется', (_name, detail) => {
    const sdk = createSdkSpies()
    const report = createChunkReloadBlockedReporter(sdk)

    expect(() => {
      report(detail)
    }).not.toThrow()
    expect(sdk.captureEvent).not.toHaveBeenCalled()
    expect(sdk.addBreadcrumb).not.toHaveBeenCalled()
  })

  it('невалидный detail не тратит дедуп: следующий валидный того же репортёра уходит', () => {
    const sdk = createSdkSpies()
    const report = createChunkReloadBlockedReporter(sdk)

    report({ reason: 'cooldown-typo' })
    report(cooldown)

    expect(sdk.captureEvent).toHaveBeenCalledTimes(1)
  })
})

describe('заголовки отчёта и ignoreErrors', () => {
  it.each(REASONS)('заголовок %s не матчится ни одним паттерном buildIgnoreErrors()', (reason) => {
    const message = toChunkReloadBlockedEvent(DETAILS[reason]).message ?? ''

    expect(message).not.toBe('')
    expect(isIgnoredSentryMessage(message)).toBe(false)
    expect(
      buildIgnoreErrors().some((pattern) =>
        typeof pattern === 'string' ? message.includes(pattern) : pattern.test(message),
      ),
    ).toBe(false)
  })

  it('контрольная пара: текст самой ошибки ignoreErrors срезает — поэтому она не exception', () => {
    expect(isIgnoredSentryMessage(CHUNK_MESSAGE)).toBe(true)
    expect(isIgnoredSentryMessage(ROUTER_MESSAGE)).toBe(true)
  })
})

describe('isChunkReloadBlockedEvent', () => {
  it('узнаёт отчёт по тегу chunk.reason', () => {
    expect(isChunkReloadBlockedEvent(toChunkReloadBlockedEvent(DETAILS['no-build-id']))).toBe(true)
  })

  it('обычные события — нет', () => {
    expect(isChunkReloadBlockedEvent({ message: 'boom' })).toBe(false)
    expect(isChunkReloadBlockedEvent({ message: 'boom', tags: { route: '/x' } })).toBe(false)
  })
})

/*
 * Сквозной прогон через настоящий клиент Sentry (helpers/sentry-pipeline.ts): ignoreErrors → beforeSend клиента с
 * реальным staleChunkFilter guard'а → транспорт. Ровно та цепочка, в которой отчёт молча терялся бы, окажись его
 * заголовок в ignoreErrors или пойди он через staleChunkFilter.
 */
describe('прохождение через Sentry-клиент', () => {
  it.each(REASONS)('отчёт %s доходит до транспорта даже со свежим stale-chunk breadcrumb', async (reason) => {
    const { send } = createPipeline({ consoleBreadcrumb: ROUTER_MESSAGE })

    const delivered = await send(toChunkReloadBlockedEvent(DETAILS[reason]))

    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toMatchObject({
      message: toChunkReloadBlockedEvent(DETAILS[reason]).message,
      fingerprint: toChunkReloadBlockedEvent(DETAILS[reason]).fingerprint,
      tags: { 'chunk.reason': reason },
    })
  })

  it('контроль стенда: обычное событие в том же окне срезает staleChunkFilter', async () => {
    const { send } = createPipeline({ consoleBreadcrumb: ROUTER_MESSAGE })

    expect(await send({ message: 'Cannot read properties of undefined (reading "p")', level: 'error' })).toEqual([])
  })

  it('контроль стенда: событие с текстом stale-chunk ошибки срезает ignoreErrors', async () => {
    const { send } = createPipeline({ consoleBreadcrumb: ROUTER_MESSAGE })

    expect(await send({ message: CHUNK_MESSAGE, level: 'error' })).toEqual([])
  })
})
