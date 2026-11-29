import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { beforeAll, describe, expect, it } from 'vitest'

/*
 * Серверный логгер на настоящем Sentry 11 под Bun: фикстура server-logger.ts поднимает `Sentry.init` с опциями модуля
 * (captureConsoleIntegration, нормализующий beforeSend), вызывает настоящий createLogger и принимает конверты вместо
 * Sentry. Проверяется то, что Sentry реально получил: заголовок с причиной (до 0.17.0 — `console.error: [jobs]
 * pg-boss: error [object Object]`, CLAIMS-PUSHKA-BIZ-1B), ровно одно событие на вызов, стек от вызывающего (по нему
 * Sentry группирует: fingerprint не задан) и строка в консоль без изменений.
 */

interface Frame {
  function?: string
  lineno?: number
  colno?: number
}
interface CrumbRecord {
  category?: string
  message?: string
  level?: string
}
interface LoggerEvent {
  message?: string
  level?: string
  logger?: string
  fingerprint?: string[]
  tags?: Record<string, string>
  extra?: { message?: string; logger?: string; args?: unknown[] }
  exception?: { values?: { type?: string; value?: string; mechanism?: { type?: string } }[] }
  threads?: { values?: { stacktrace?: { frames?: Frame[] } }[] }
  breadcrumbs?: CrumbRecord[]
}
interface Outcome {
  events: LoggerEvent[]
  consoleCalls: { level: string; args: unknown[] }[]
}

const FIXTURE = fileURLToPath(new URL('../fixtures/sentry-traffic/server-logger.ts', import.meta.url))
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const WORKER = '6f1c2a8e-3b7d-4c11-9a52-0e4f8d2b7c13'

let outcome: Outcome

beforeAll(() => {
  /* Логгер заводит события только в production: NODE_ENV читается при загрузке его модуля. */
  const proc = spawnSync(process.versions.bun ? process.execPath : 'bun', [FIXTURE], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 90_000,
    env: { ...process.env, NODE_ENV: 'production' },
  })
  if (proc.status !== 0) {
    throw new Error(`Фикстура упала (status=${String(proc.status)}): ${proc.stderr.slice(-2000)}`)
  }
  /* Сводка — последняя строка stdout: перед ней логгер печатает свой info. */
  outcome = JSON.parse(proc.stdout.trim().split('\n').at(-1) ?? 'null') as Outcome
})

/*
 * Порядок событий в `outcome.events` — порядок, в котором конверты дошли до приёмника, а не порядок вызовов логгера:
 * каждое событие уходит отдельным параллельным запросом и под нагрузкой обгоняет соседей (в CI два события одного
 * сообщения пришли в обратном порядке). Поэтому событие выбирается только по тому, что оно несёт, — заголовку,
 * значению исключения или метке места вызова `site` в аргументах, — но не по позиции в списке.
 */
function eventsWithMessage(message: string): LoggerEvent[] {
  return outcome.events.filter((event) => event.message === message)
}

/* Ровно одно событие: при нескольких совпадениях «первое» было бы выбором по порядку прихода. */
function exactlyOne(found: LoggerEvent[], what: string): LoggerEvent {
  const [only] = found
  if (found.length !== 1 || only === undefined) {
    throw new Error(
      `${what}: нужно ровно одно событие, найдено ${String(found.length)}; есть: ${JSON.stringify(outcome.events.map((e) => e.message))}`,
    )
  }
  return only
}

function eventWithMessage(message: string): LoggerEvent {
  return exactlyOne(eventsWithMessage(message), `заголовок «${message}»`)
}

/* Метку `site` фикстура кладёт в первый аргумент логгера, он едет в `extra.args`. */
function siteOf(event: LoggerEvent): unknown {
  const [first] = event.extra?.args ?? []
  return typeof first === 'object' && first !== null && 'site' in first ? first.site : undefined
}

function eventAtSite(message: string, site: string): LoggerEvent {
  return exactlyOne(
    eventsWithMessage(message).filter((event) => siteOf(event) === site),
    `заголовок «${message}», место «${site}»`,
  )
}

/* Кадры стека message-события (normalizeMessageEvent переносит его в threads); порядок — от старых к новым. */
function framesOf(event: LoggerEvent | undefined): Frame[] {
  return event?.threads?.values?.[0]?.stacktrace?.frames ?? []
}

const PG_BOSS = '[jobs] pg-boss: error: server shutting down (Queue: emails.send, Worker: <uuid>)'
const SOURCE_DOWN = '[amo-engine] Источник недоступен: ECONNRESET'

describe('логгер заводит issue сам: заголовок', () => {
  it('объект с причиной в args: заголовок `[tag] message: причина` без UUID, а не `console.error: … [object Object]`', () => {
    const event = eventWithMessage(PG_BOSS)
    expect(event.level).toBe('error')
    expect(event.tags).toEqual({ source: 'jobs' })
    expect(event.message).not.toContain('[object Object]')
    expect(event.message).not.toContain(WORKER)
    /* Событие логгера, а не console-событие captureConsole. */
    expect(event.logger).toBeUndefined()
    expect(event.extra).toMatchObject({
      message: 'pg-boss: error',
      args: [{ error: `server shutting down (Queue: emails.send, Worker: ${WORKER})`, suppressed: 0 }],
    })
  })

  it('beforeSend модуля переносит стек в threads: событие message-типа, заголовок — первая строка сообщения', () => {
    const event = eventWithMessage(PG_BOSS)
    expect(event.exception).toBeUndefined()
    expect(framesOf(event).length).toBeGreaterThan(0)
  })

  it('поле error объекта — Error: причина — его message', () => {
    const event = eventWithMessage('[jobs] Источник files упал (http): upstream 502')
    expect(event.level).toBe('warning')
  })
})

describe('логгер заводит issue сам: группировка по стеку места вызова', () => {
  it('fingerprint не задан ни у одного события логгера: сообщение и причина группировку не дробят', () => {
    const own = outcome.events.filter((event) => event.logger !== 'console')
    expect(own.length).toBeGreaterThan(0)
    expect(own.every((event) => event.fingerprint === undefined)).toBe(true)
  })

  it('одно место вызова, разные id в сообщении: заголовки разные, кадры стека одинаковые — одна issue', () => {
    const first = eventWithMessage('[amo-engine] Команда amo.update (#12345) упала')
    const second = eventWithMessage('[amo-engine] Команда amo.update (#67890) упала')
    expect(first.level).toBe('warning')
    expect(framesOf(first).at(-1)?.function).toBe('commandSite')
    expect(framesOf(first)).toEqual(framesOf(second))
  })

  it('одно сообщение из двух мест вызова: заголовок один, кадры разные — две issue', () => {
    /* Выбор по метке места вызова, а не по позиции: порядок прихода событий в приёмник случаен. */
    expect(eventsWithMessage(SOURCE_DOWN)).toHaveLength(2)
    const one = eventAtSite(SOURCE_DOWN, 'one')
    const two = eventAtSite(SOURCE_DOWN, 'two')
    expect(one.fingerprint).toBeUndefined()
    expect(two.fingerprint).toBeUndefined()
    expect(framesOf(one).at(-1)?.function).toBe('sourceOneSite')
    expect(framesOf(two).at(-1)?.function).toBe('sourceTwoSite')
    expect(framesOf(one).at(-1)?.lineno).not.toBe(framesOf(two).at(-1)?.lineno)
    expect(framesOf(one)).not.toEqual(framesOf(two))
  })

  it('Error в args: captureException — настоящий тип, сообщение и стек; группировка по умолчанию', () => {
    const event = outcome.events.find((entry) => entry.exception?.values?.some((value) => value.value === 'boom-typed'))
    expect(event?.exception?.values?.at(-1)).toMatchObject({ type: 'TypeError', value: 'boom-typed' })
    expect(event?.tags).toEqual({ source: 'jobs' })
    expect(event?.extra).toMatchObject({ logger: '[jobs] Task sync failed' })
    expect(event?.fingerprint).toBeUndefined()
    expect(event?.level).toBe('error')
  })
})

describe('логгер заводит issue сам: стек и дубли', () => {
  it('стек события начинается с вызывающего: кадров обвязки логгера в нём нет', () => {
    const names = framesOf(eventWithMessage(PG_BOSS)).map((frame) => frame.function)
    /* Порядок кадров Sentry — от старых к новым: верхний кадр последний. */
    expect(names.at(-1)).toBe('pgBossSite')
    for (const internal of ['warn', 'error', 'problem', 'buildLoggerReport', 'stackFrom', 'sendLoggerReport']) {
      expect(names).not.toContain(internal)
    }
  })

  it('стек доходит до вызывающего и выше: вся цепочка entrySite → middleSite → leafSite', () => {
    const names = framesOf(eventWithMessage('[jobs] вложенный вызов')).map((frame) => frame.function)
    expect(names.slice(-3)).toEqual(['entrySite', 'middleSite', 'leafSite'])
  })

  it('восемь вызовов логгера — восемь событий, плюс одно контрольное от чужого console.error', () => {
    const own = outcome.events.filter((event) => event.logger !== 'console')
    const thirdParty = outcome.events.filter((event) => event.logger === 'console')
    expect(own).toHaveLength(8)
    expect(thirdParty).toHaveLength(1)
    /* Контроль: captureConsoleIntegration жива и по-прежнему ловит чужой console. */
    expect(thirdParty[0]?.exception?.values?.[0]).toMatchObject({ value: 'third-party-error' })
    expect(thirdParty[0]?.exception?.values?.[0]?.mechanism?.type).toBe('auto.core.capture_console')
  })
})

describe('логгер заводит issue сам: консоль и крошки', () => {
  it('строки в консоль — те же, что до 0.17.0: `[tag]`, сообщение, аргументы; по одной на вызов', () => {
    const lines = outcome.consoleCalls.filter(
      ({ args }) => typeof args[0] === 'string' && /^\[(?:jobs|amo-engine)\]$/u.test(args[0]),
    )
    expect(lines).toEqual([
      {
        level: 'error',
        args: [
          '[jobs]',
          'pg-boss: error',
          { error: `server shutting down (Queue: emails.send, Worker: ${WORKER})`, suppressed: 0 },
        ],
      },
      { level: 'warn', args: ['[amo-engine]', 'Команда amo.update (#12345) упала'] },
      { level: 'warn', args: ['[amo-engine]', 'Команда amo.update (#67890) упала'] },
      /* Error в JSON — пустой объект: важно, что он передан аргументом, как раньше. */
      { level: 'error', args: ['[jobs]', 'Task sync failed', {}] },
      { level: 'warn', args: ['[jobs]', 'Источник files упал (http)', { error: {} }] },
      { level: 'info', args: ['[jobs]', 'synced', { count: 5 }] },
      { level: 'warn', args: ['[amo-engine]', 'Источник недоступен', { error: 'ECONNRESET', site: 'one' }] },
      { level: 'warn', args: ['[amo-engine]', 'Источник недоступен', { error: 'ECONNRESET', site: 'two' }] },
      { level: 'warn', args: ['[jobs]', 'вложенный вызов'] },
    ])
  })

  it('крошки warn/error логгера: по одной, с заголовком; строки логгера SDK крошками не дублирует', () => {
    const carrier = outcome.events.find((event) => event.logger === 'console')
    const crumbs = (carrier?.breadcrumbs ?? []).filter(
      (crumb) => crumb.category === 'console' && crumb.level !== 'info',
    )
    const messages = crumbs.map((crumb) => crumb.message)
    expect(messages).toEqual([
      PG_BOSS,
      '[amo-engine] Команда amo.update (#12345) упала',
      '[amo-engine] Команда amo.update (#67890) упала',
      '[jobs] Task sync failed: boom-typed',
      '[jobs] Источник files упал (http): upstream 502',
      SOURCE_DOWN,
      SOURCE_DOWN,
      '[jobs] вложенный вызов',
      '[third-party] raw console call Error: third-party-error',
    ])
  })

  it('info остаётся как был: крошка категории тега', () => {
    const carrier = outcome.events.find((event) => event.logger === 'console')
    expect(carrier?.breadcrumbs).toEqual(
      expect.arrayContaining([expect.objectContaining({ category: 'jobs', message: 'synced', level: 'info' })]),
    )
  })
})
