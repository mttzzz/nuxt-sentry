import { beforeEach, describe, expect, it, vi } from 'vitest'

import { defineSentryTask, runSentryTaskBody } from '../../src/runtime/utils/define-sentry-task'

const mocks = vi.hoisted(() => {
  const taskLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  return {
    taskLogger,
    defineTask: vi.fn((task: unknown) => task),
    createLogger: vi.fn((_tag: string) => taskLogger),
  }
})

/* Модуль nitro/task тянет #nitro/virtual/tasks — только в nitro-бандле. */
vi.mock('nitro/task', () => ({ defineTask: mocks.defineTask }))
vi.mock('../../src/runtime/utils/logger', () => ({ createLogger: mocks.createLogger }))

function makeLogger() {
  return { error: vi.fn<(msg: string, ...args: unknown[]) => void>() }
}

const TASK_META = { name: 'test:demo' }

describe('runSentryTaskBody', () => {
  it('success → { result: "success", ...data }, logger.error не зовётся', async () => {
    const logger = makeLogger()
    const run = vi.fn(() => Promise.resolve({ enriched: 5, skipped: 0 }))

    const out = await runSentryTaskBody({ meta: TASK_META, run, logger })

    expect(out).toEqual({ result: 'success', enriched: 5, skipped: 0 })
    expect(run).toHaveBeenCalledTimes(1)
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('throws Error → ровно один logger.error с тем же объектом ошибки + { result: "error", message }', async () => {
    const logger = makeLogger()
    const err = new Error('boom')
    const run = vi.fn(() => Promise.reject(err))

    const out = await runSentryTaskBody({ meta: TASK_META, run, logger })

    expect(out).toEqual({ result: 'error', message: 'boom' })
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error.mock.calls[0]?.[0]).toBe('Task test:demo failed')
    expect(logger.error.mock.calls[0]?.[1]).toBe(err)
  })

  it('throws non-Error → message = String(value), один logger.error со значением как есть', async () => {
    const logger = makeLogger()
    // oxlint-disable-next-line prefer-promise-reject-errors -- Намеренно тестируем non-Error rejection path
    const run = vi.fn(() => Promise.reject('string-error'))

    const out = await runSentryTaskBody({ meta: TASK_META, run, logger })

    expect(out).toEqual({ result: 'error', message: 'string-error' })
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error.mock.calls[0]?.slice(0, 2)).toEqual(['Task test:demo failed', 'string-error'])
  })
})

interface NitroTask {
  meta: Record<string, unknown>
  run: () => Promise<unknown>
}

function register(options: Parameters<typeof defineSentryTask>[0]): NitroTask {
  defineSentryTask(options)
  return mocks.defineTask.mock.calls.at(-1)?.[0] as NitroTask
}

describe('defineSentryTask: обвязка над Nitro defineTask', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('Nitro получает только name и description, logger — с тегом task:<name>', async () => {
    const run = vi.fn((_context: { logger: unknown }) => Promise.resolve({ done: 1 }))

    const task = register({ meta: { name: 'amo-sync', description: 'Sync' }, run })

    expect(task.meta).toEqual({ name: 'amo-sync', description: 'Sync' })
    expect(mocks.createLogger).toHaveBeenCalledWith('task:amo-sync')
    expect(await task.run()).toEqual({ result: 'success', done: 1 })
    expect(run).toHaveBeenCalledWith({ logger: mocks.taskLogger })
  })

  it('сбой run не пробрасывается в Nitro: { result: "error", message } и logger.error', async () => {
    const err = new Error('upstream 500')
    const task = register({ meta: { name: 'fails', description: 'd' }, run: () => Promise.reject(err) })

    await expect(task.run()).resolves.toEqual({ result: 'error', message: 'upstream 500' })
    expect(mocks.taskLogger.error).toHaveBeenCalledTimes(1)
    expect(mocks.taskLogger.error).toHaveBeenCalledWith('Task fails failed', err)
  })
})
