import type { Event, StackFrame } from '@sentry/core'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { createLogger, type ClientLogger } from '../../src/runtime/utils/client-logger'
import { installCaptureClient } from './helpers/capture-client'

/*
 * Браузерный логгер на настоящем SDK: клиент с captureConsoleIntegration (как в init модуля), console-крошками SDK и
 * композитным beforeSend модуля; вместо сети — запись конвертов. Проверяется то, что видит Sentry: ровно одно событие
 * на вызов логгера, заголовок с причиной вместо `[object Object]`, группировка по стеку места вызова (fingerprint не
 * задаётся) и отсутствие дублей по console-строке, которую SDK иначе превратил бы во второй issue.
 */
const consoleSpies = {
  error: vi.spyOn(console, 'error').mockImplementation(() => {}),
  warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
}
/* После спаев: SDK запомнит их как оригинальные console-методы (см. helpers/capture-client.ts). */
const client = installCaptureClient()

beforeEach(async () => {
  consoleSpies.error.mockClear()
  consoleSpies.warn.mockClear()
  await client.drain()
})

afterAll(async () => {
  await client.dispose()
})

/* Кадры события: стек message-события лежит в threads (normalizeMessageEvent); порядок — от старых к новым. */
function framesOf(event: Event | undefined): StackFrame[] {
  return event?.threads?.values?.[0]?.stacktrace?.frames ?? []
}

/*
 * Порядок, в котором SDK отдаёт события транспорту, — не контракт (обработка события может стать асинхронной), поэтому
 * событие выбирается только по тому, что оно несёт: заголовку или метке места вызова `site` в аргументах логгера, —
 * а не по позиции в списке.
 */
function exactlyOne(found: Event[], what: string): Event {
  const [only] = found
  if (found.length !== 1 || only === undefined) {
    throw new Error(`${what}: нужно ровно одно событие, найдено ${String(found.length)}`)
  }
  return only
}

function eventWithMessage(events: Event[], message: string): Event {
  return exactlyOne(
    events.filter((event) => event.message === message),
    `заголовок «${message}»`,
  )
}

/* Метка `site` едет в первом аргументе логгера, то есть в `extra.args`. */
function siteOf(event: Event): unknown {
  const args: unknown = event.extra?.args
  const list: unknown[] = Array.isArray(args) ? args : []
  const [first] = list
  return typeof first === 'object' && first !== null && 'site' in first ? first.site : undefined
}

function eventAtSite(events: Event[], site: string): Event {
  return exactlyOne(
    events.filter((event) => siteOf(event) === site),
    `место «${site}»`,
  )
}

/* Места вызова логгера: по имени функции их различает стек. Вызовы не хвостовые — результат нигде не нужен, а
 * `void`-функция с вызовом в конце кадр не теряет. */
function commandFailed(logger: ClientLogger, id: number): void {
  logger.warn(`Команда amo.update (#${String(id)}) упала`)
}

function sourceOneFailed(logger: ClientLogger): void {
  logger.warn('Источник недоступен', { site: 'one' })
}

function sourceTwoFailed(logger: ClientLogger): void {
  logger.warn('Источник недоступен', { site: 'two' })
}

function entryPoint(logger: ClientLogger): void {
  middleLayer(logger)
}

function middleLayer(logger: ClientLogger): void {
  leafCall(logger)
}

function leafCall(logger: ClientLogger): void {
  logger.error('глубокий вызов')
}

describe('client createLogger на настоящем SDK', () => {
  it('error с причиной в объекте: одно событие, в заголовке причина, а не [object Object]', async () => {
    createLogger('media-upload').error('Не удалось загрузить файл', { error: 'Failed to fetch', size: 1024 })

    const events = await client.drain()
    expect(events).toHaveLength(1)
    const [event] = events
    expect(event?.message).toBe('[media-upload] Не удалось загрузить файл: Failed to fetch')
    expect(event?.message).not.toContain('[object Object]')
    expect(event).toMatchObject({
      level: 'error',
      tags: { source: 'media-upload' },
      extra: { message: 'Не удалось загрузить файл', args: [{ error: 'Failed to fetch', size: 1024 }] },
    })
    /* Группировка — по стеку места вызова: fingerprint не задаётся, причина живёт только в заголовке. */
    expect(event?.fingerprint).toBeUndefined()
    /* Стек уехал в threads (normalizeMessageEvent): событие message-типа, заголовок — первая строка сообщения. */
    expect(event?.exception).toBeUndefined()
    expect(event?.threads?.values?.[0]?.stacktrace?.frames?.length).toBeGreaterThan(0)
    /* Логгер завёл событие сам: оно не console-событие captureConsole. */
    expect(event?.logger).toBeUndefined()
  })

  it('error с Error: одно событие-исключение с настоящим типом и сообщением, [tag] message — в extra.logger', async () => {
    createLogger('profile').error('загрузка не удалась', new TypeError('boom-typed'))

    const events = await client.drain()
    expect(events).toHaveLength(1)
    const [event] = events
    expect(event?.exception?.values?.at(-1)).toMatchObject({ type: 'TypeError', value: 'boom-typed' })
    expect(event).toMatchObject({
      level: 'error',
      tags: { source: 'profile' },
      extra: { logger: '[profile] загрузка не удалась' },
    })
    /* Группировка по умолчанию: свой fingerprint не задаётся. */
    expect(event?.fingerprint).toBeUndefined()
  })

  it('одно место вызова с разными id в сообщении: заголовки разные, fingerprint не задан, стеки совпадают — одна issue', async () => {
    const logger = createLogger('amo-engine')

    for (const id of [12345, 67890]) {
      commandFailed(logger, id)
    }

    const events = await client.drain()
    expect(events).toHaveLength(2)
    const first = eventWithMessage(events, '[amo-engine] Команда amo.update (#12345) упала')
    const second = eventWithMessage(events, '[amo-engine] Команда amo.update (#67890) упала')
    expect(events.every((event) => event.fingerprint === undefined)).toBe(true)
    expect(events.every((event) => event.level === 'warning')).toBe(true)
    expect(framesOf(first).length).toBeGreaterThan(0)
    expect(framesOf(first)).toEqual(framesOf(second))
  })

  it('одно сообщение из двух мест вызова: заголовок один, стеки разные, fingerprint не задан — две issue', async () => {
    const logger = createLogger('sources')

    sourceOneFailed(logger)
    sourceTwoFailed(logger)

    const events = await client.drain()
    expect(events).toHaveLength(2)
    const one = eventAtSite(events, 'one')
    const two = eventAtSite(events, 'two')
    expect(one.message).toBe('[sources] Источник недоступен')
    expect(two.message).toBe(one.message)
    expect(one.fingerprint).toBeUndefined()
    expect(two.fingerprint).toBeUndefined()
    expect(framesOf(one).at(-1)?.function).toBe('sourceOneFailed')
    expect(framesOf(two).at(-1)?.function).toBe('sourceTwoFailed')
    expect(framesOf(one)).not.toEqual(framesOf(two))
  })

  it('стек доходит до вызывающего и выше, кадров самого логгера в нём нет', async () => {
    entryPoint(createLogger('deep'))

    const [event] = await client.drain()
    const names = framesOf(event).map((frame) => frame.function)
    expect(names.slice(-3)).toEqual(['entryPoint', 'middleLayer', 'leafCall'])
    for (const internal of ['warn', 'error', 'emit', 'buildLoggerReport', 'stackFrom']) {
      expect(names).not.toContain(internal)
    }
  })

  it('строка в console побайтово прежняя; captureConsole дублей не заводит, чужой console — заводит', async () => {
    const logger = createLogger('dup-check')

    logger.error('first', { error: 'x' })
    logger.warn('second', new Error('y'))
    logger.error('third')

    expect(consoleSpies.error.mock.calls).toEqual([
      ['[dup-check]', 'first', { error: 'x' }],
      ['[dup-check]', 'third'],
    ])
    expect(consoleSpies.warn.mock.calls).toEqual([['[dup-check]', 'second', new Error('y')]])
    /* Три вызова — три события, не шесть. */
    expect(await client.drain()).toHaveLength(3)

    /* Контроль: инструментация жива — чужой console.error становится событием через captureConsoleIntegration. */
    // oxlint-disable-next-line no-console -- Контроль канала захвата консоли
    console.error('[third-party] raw console call')
    const events = await client.drain()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ logger: 'console', level: 'error' })
  })

  it('крошки: по одной console-крошке на вызов логгера, с заголовком; SDK своих по этой строке не добавляет', async () => {
    createLogger('crumbs').error('pg-boss: error', { error: 'server shutting down' })
    /* Контроль: чужой console.warn получает крошку SDK. */
    // oxlint-disable-next-line no-console -- Контроль канала захвата консоли
    console.warn('[third-party] crumb control')
    /* Событие-носитель: его breadcrumbs — вся лента сцены до этого момента. */
    // oxlint-disable-next-line no-console -- Событие-носитель крошек
    console.error('[third-party] carrier')

    const events = await client.drain()
    /* Носитель — событие последнего чужого console.error: его крошки — вся лента сцены до этого вызова. */
    const carrier = eventWithMessage(events, '[third-party] carrier')
    const messages = (carrier.breadcrumbs ?? [])
      .filter((crumb) => crumb.category === 'console')
      .map((crumb) => crumb.message)
    expect(messages).toContain('[crumbs] pg-boss: error: server shutting down')
    /* Строка логгера от SDK дала бы ещё и `[crumbs] pg-boss: error [object Object]`. */
    expect(messages.filter((message) => message?.startsWith('[crumbs]'))).toHaveLength(1)
    expect(messages.some((message) => message?.includes('[object Object]'))).toBe(false)
    expect(messages).toContain('[third-party] crumb control')
  })
})
