import { beforeEach, describe, expect, it, vi } from 'vitest'

import { withSentryConsumer } from '../../src/runtime/utils/sentry-queue'

const mocks = vi.hoisted(() => ({ captureException: vi.fn() }))

vi.mock('@sentry/bun', () => ({ captureException: mocks.captureException }))

const JOB = { id: 'job-1', name: 'process-image', data: { payload: 'x' }, attemptsMade: 0 }

describe('withSentryConsumer', () => {
  beforeEach(() => {
    mocks.captureException.mockClear()
  })

  it('успех: возвращает результат обработчика, в Sentry ничего не уходит', async () => {
    const result = await withSentryConsumer('media', JOB as never, () => Promise.resolve('done'))

    expect(result).toBe('done')
    expect(mocks.captureException).not.toHaveBeenCalled()
  })

  it('ошибка обработчика пробрасывается тем же объектом: Bull видит отказ и повторяет задачу по своим правилам', async () => {
    const err = new Error('processing failed')

    await expect(withSentryConsumer('media', JOB as never, () => Promise.reject(err))).rejects.toBe(err)
  })

  it('captureException получает ошибку, тег queue.name и контекст job (id, name, attemptsMade) — и ничего сверх', async () => {
    const err = new Error('processing failed')
    const retried = { id: 42, name: 'resize', data: { payload: 'x' }, attemptsMade: 2 }

    await expect(withSentryConsumer('media', retried as never, () => Promise.reject(err))).rejects.toBe(err)

    expect(mocks.captureException).toHaveBeenCalledOnce()
    expect(mocks.captureException).toHaveBeenCalledWith(err, {
      tags: { 'queue.name': 'media' },
      contexts: { job: { id: 42, name: 'resize', attemptsMade: 2 } },
    })
  })

  it('данные задачи в событие не попадают: ни аргументы, ни поля `_sentry*` задач, поставленных до 2.0', async () => {
    const legacyJob = {
      id: 'job-2',
      name: '__default__',
      data: { password: 'hunter2', _sentryTrace: 'abc-123', _sentryBaggage: 'sentry-x=y', _sentryPublishedAt: 1 },
      attemptsMade: 1,
    }

    await expect(
      withSentryConsumer('media', legacyJob as never, () => Promise.reject(new Error('boom'))),
    ).rejects.toThrow('boom')

    const sent = JSON.stringify(mocks.captureException.mock.calls)
    for (const leaked of ['hunter2', '_sentryTrace', 'abc-123', 'sentry-x=y']) {
      expect(sent, leaked).not.toContain(leaked)
    }
  })

  it('поля `_sentry*` в данных задач, поставленных до 2.0, обработчик не читает и не меняет', async () => {
    const legacyJob = {
      id: 'job-3',
      name: '__default__',
      data: { payload: 'x', _sentryTrace: 'abc-123', _sentryBaggage: 'sentry-x=y', _sentryPublishedAt: 1 },
      attemptsMade: 1,
    }
    const fn = vi.fn(() => Promise.resolve('ok'))

    await expect(withSentryConsumer('media', legacyJob as never, fn)).resolves.toBe('ok')
    expect(fn).toHaveBeenCalledOnce()
    expect(legacyJob.data).toEqual({
      payload: 'x',
      _sentryTrace: 'abc-123',
      _sentryBaggage: 'sentry-x=y',
      _sentryPublishedAt: 1,
    })
  })
})
