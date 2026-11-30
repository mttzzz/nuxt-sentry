import type { Event } from '@sentry/core'
import * as Sentry from '@sentry/vue'
import { describe, expect, it } from 'vitest'

import {
  createChunkReloadBlockedReporter,
  toChunkReloadBlockedEvent,
  toNotStaleBreadcrumb,
  type NotStaleDetail,
} from '../../src/runtime/utils/chunk-reload-report'
import { installCaptureClient } from './helpers/capture-client'
import { createSdkSpies } from './helpers/chunk-reload-sdk'
import { createPipeline } from './helpers/sentry-pipeline'

/*
 * `not-stale` — breadcrumb вместо события (Sentry AI-PUSHKA-BIZ-8Q). Здесь: отображение detail в запись, маршрутизация
 * SDK-пути (addBreadcrumb, а не captureEvent), дедупликация и поведение записи в настоящем клиенте Sentry. События
 * остальных причин проверяют chunk-reload-report.test.ts и chunk-reload-retry-failed.test.ts.
 */

const TITLE = 'Чанк не загрузился, билд актуален'
const CHUNK_MESSAGE = 'Failed to fetch dynamically imported module: https://cdn-ai.pushka.biz/_nuxt/Dxf3k1.js'
const OTHER_CHUNK_MESSAGE = 'Failed to fetch dynamically imported module: https://cdn-ai.pushka.biz/_nuxt/Bq72aZ.js'
const PROBES = ['b-1', 'b-1', '', 'b-1']

function makeError(message = CHUNK_MESSAGE, name = 'TypeError'): Error {
  const error = new Error(message)
  error.name = name
  error.stack = `${name}: ${message}\n    at loadChunk (https://ai.pushka.biz/_nuxt/entry.js:1:2)`
  return error
}

const NOT_STALE: NotStaleDetail = { reason: 'not-stale', error: makeError(), probes: PROBES, buildId: 'b-1' }

function notStaleWith(error: unknown): NotStaleDetail {
  return { reason: 'not-stale', error, probes: [], buildId: 'b' }
}

interface CrumbError {
  name?: string
  message: string
}

/* Что запись сообщает об ошибке (поле data.error). */
function errorOf(detail: NotStaleDetail): CrumbError | undefined {
  return toNotStaleBreadcrumb(detail).data?.error as CrumbError | undefined
}

describe('toNotStaleBreadcrumb', () => {
  it('warning-запись: category chunk-reload, прежний заголовок, в data — ошибка (name, message), пробы и build-id', () => {
    expect(toNotStaleBreadcrumb(NOT_STALE)).toEqual({
      category: 'chunk-reload',
      level: 'warning',
      message: TITLE,
      data: { error: { name: 'TypeError', message: CHUNK_MESSAGE }, probes: PROBES, buildId: 'b-1' },
    })
  })

  it('краткая сводка: у ошибки только name и message, стека и полного текста в записи нет', () => {
    const error = makeError('x'.repeat(5000))
    error.stack = `TypeError: ${'s'.repeat(9000)}`

    const crumb = toNotStaleBreadcrumb(notStaleWith(error))

    expect(Object.keys(errorOf(notStaleWith(error)) ?? {})).toEqual(['name', 'message'])
    expect(JSON.stringify(crumb)).not.toContain('s'.repeat(50))
    expect(JSON.stringify(crumb).length).toBeLessThan(500)
  })

  it.each([
    ['длинное сообщение — первые 200 символов', makeError('x'.repeat(5000)), 'x'.repeat(200)],
    ['суррогатная пара на границе не режется пополам', makeError(`${'a'.repeat(199)}😀tail`), 'a'.repeat(199)],
    [
      'перевод строки и пробелы схлопываются в один пробел',
      makeError('Failed to fetch\n  dynamically imported\r\nmodule'),
      'Failed to fetch dynamically imported module',
    ],
    ['строка вместо Error', 'Importing a module script failed.', 'Importing a module script failed.'],
    ['объект с message', { message: 'from event', filename: 'x.js' }, 'from event'],
    ['объект без message — его JSON', { code: 7 }, '{"code":7}'],
    ['число', 404, '404'],
  ])('ошибка: %s — текст как у тега chunk.error', (_name, error, expected) => {
    const message = errorOf(notStaleWith(error))?.message
    const tag = toChunkReloadBlockedEvent({ reason: 'no-build-id', error }).tags?.['chunk.error']

    expect(message).toBe(expected)
    expect(message).toBe(tag)
    expect(String(message).isWellFormed()).toBe(true)
  })

  it('name — только у ошибки с непустым именем; длинное имя режется так же, как текст', () => {
    expect(errorOf(notStaleWith('строка'))).toEqual({ message: 'строка' })
    expect(errorOf(notStaleWith(makeError(CHUNK_MESSAGE, '')))).toEqual({ message: CHUNK_MESSAGE })
    expect(errorOf(notStaleWith(makeError(CHUNK_MESSAGE, 'N'.repeat(500))))?.name).toBe('N'.repeat(200))
  })

  it.each([undefined, null])('ошибки нет (%s): поля error в data нет, пробы и build-id на месте', (missing) => {
    expect(toNotStaleBreadcrumb(notStaleWith(missing)).data).toEqual({ probes: [], buildId: 'b' })
  })

  it('пустое сообщение: об ошибке известно имя, текст пуст', () => {
    expect(errorOf(notStaleWith(makeError('')))).toEqual({ name: 'TypeError', message: '' })
  })

  it('объект, чьё чтение свойств бросает: запись уходит без сведений об ошибке, а не теряется', () => {
    const hostile = new Proxy(
      {},
      {
        has() {
          throw new Error('revoked')
        },
      },
    )

    expect(toNotStaleBreadcrumb(notStaleWith(hostile))).toEqual({
      category: 'chunk-reload',
      level: 'warning',
      message: TITLE,
      data: { probes: [], buildId: 'b' },
    })
  })

  it('поля чужой ревизии guard с неверным типом отбрасываются, а не пишутся в data как есть', () => {
    const detail = { reason: 'not-stale', probes: ['/a', 7, null], buildId: 42 } as unknown as NotStaleDetail

    expect(toNotStaleBreadcrumb(detail).data).toEqual({ probes: ['/a'] })
  })

  it('detail без полей (старая ревизия guard): запись всё равно есть, data пуст', () => {
    expect(toNotStaleBreadcrumb({ reason: 'not-stale' } as unknown as NotStaleDetail)).toEqual({
      category: 'chunk-reload',
      level: 'warning',
      message: TITLE,
      data: {},
    })
  })
})

describe('SDK-путь: not-stale — breadcrumb, а не событие', () => {
  it('addBreadcrumb с готовой записью, captureEvent не вызывается', () => {
    const sdk = createSdkSpies()

    createChunkReloadBlockedReporter(sdk)(NOT_STALE)

    expect(sdk.addBreadcrumb).toHaveBeenCalledTimes(1)
    expect(sdk.addBreadcrumb).toHaveBeenCalledWith(toNotStaleBreadcrumb(NOT_STALE))
    expect(sdk.captureEvent).not.toHaveBeenCalled()
  })

  it('дедупликация: повторы not-stale (другая ошибка, другой build-id) — одна запись на загрузку страницы, первая', () => {
    const sdk = createSdkSpies()
    const report = createChunkReloadBlockedReporter(sdk)

    report(NOT_STALE)
    report({ ...NOT_STALE, error: makeError(OTHER_CHUNK_MESSAGE) })
    report({ ...NOT_STALE, buildId: 'другой' })
    report(NOT_STALE)

    expect(sdk.addBreadcrumb).toHaveBeenCalledTimes(1)
    expect(sdk.addBreadcrumb).toHaveBeenCalledWith(toNotStaleBreadcrumb(NOT_STALE))
    expect(sdk.captureEvent).not.toHaveBeenCalled()
  })

  it('счёт у каждого reason свой: not-stale не гасит события других причин и не гасится ими', () => {
    const sdk = createSdkSpies()
    const report = createChunkReloadBlockedReporter(sdk)

    report({ reason: 'cooldown', error: makeError(), buildId: 'b-3' })
    report(NOT_STALE)
    report({ reason: 'no-build-id', error: makeError() })
    report(NOT_STALE)
    report({ reason: 'cooldown', error: makeError(), buildId: 'b-3' })

    expect(sdk.addBreadcrumb).toHaveBeenCalledTimes(1)
    expect(sdk.captureEvent.mock.calls.map(([event]) => event.tags?.['chunk.reason'])).toEqual([
      'cooldown',
      'no-build-id',
    ])
  })

  it('дедуп у каждого репортёра свой (новая загрузка страницы — новая запись)', () => {
    const first = createSdkSpies()
    const second = createSdkSpies()

    createChunkReloadBlockedReporter(first)(NOT_STALE)
    createChunkReloadBlockedReporter(second)(NOT_STALE)

    expect(first.addBreadcrumb).toHaveBeenCalledTimes(1)
    expect(second.addBreadcrumb).toHaveBeenCalledTimes(1)
  })

  it('невалидный detail не тратит дедуп: следующий валидный not-stale того же репортёра пишется', () => {
    const sdk = createSdkSpies()
    const report = createChunkReloadBlockedReporter(sdk)

    report({ reason: 'not-stale-typo' })
    report(NOT_STALE)

    expect(sdk.addBreadcrumb).toHaveBeenCalledTimes(1)
  })
})

/*
 * Запись живёт в ленте вкладки и уезжает с первым чужим событием. staleChunkFilter guard'а дропает событие, если в
 * последние 5 с в ленте был console.error про stale-chunk — запись not-stale такой не считается, иначе она срезала бы
 * все события вкладки, пока не вытеснена из ленты.
 */
describe('breadcrumb not-stale в настоящем клиенте Sentry', () => {
  const crash: Event = { message: 'Cannot read properties of undefined (reading "p")', level: 'error' }

  it('следующее событие вкладки несёт запись в breadcrumbs, и staleChunkFilter его не срезает', async () => {
    const { scope, send } = createPipeline()
    const report = createChunkReloadBlockedReporter({
      ...createSdkSpies(),
      addBreadcrumb: (breadcrumb) => {
        scope.addBreadcrumb(breadcrumb)
      },
    })

    report(NOT_STALE)
    const delivered = await send(crash)

    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.breadcrumbs).toEqual([expect.objectContaining(toNotStaleBreadcrumb(NOT_STALE))])
  })

  it('контроль стенда: console.error про тот же чанк в ленте срезал бы событие', async () => {
    const { send } = createPipeline({ consoleBreadcrumb: CHUNK_MESSAGE })

    expect(await send(crash)).toEqual([])
  })

  /* Вызовы SDK — те же, что в plugin.client.ts: делегаты к Sentry.captureEvent и Sentry.addBreadcrumb. */
  it('глобальный API SDK: Sentry.addBreadcrumb кладёт запись в ленту, события отчёт не заводит', async () => {
    const client = installCaptureClient()
    try {
      const report = createChunkReloadBlockedReporter({
        captureEvent: (event) => {
          Sentry.captureEvent(event)
        },
        addBreadcrumb: (breadcrumb) => {
          Sentry.addBreadcrumb(breadcrumb)
        },
      })

      report(NOT_STALE)

      expect(await client.drain()).toEqual([])
      Sentry.captureMessage('Следующее событие вкладки')
      const [event, ...rest] = await client.drain()
      expect(rest).toEqual([])
      expect(event?.breadcrumbs).toEqual([expect.objectContaining(toNotStaleBreadcrumb(NOT_STALE))])
    } finally {
      await client.dispose()
    }
  })
})
