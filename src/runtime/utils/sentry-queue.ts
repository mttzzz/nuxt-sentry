/*
 * Bull: отчёт в Sentry об упавшей задаче очереди.
 *
 * withSentryConsumer(queueName, job, fn) — обёртка вокруг обработчика задачи: ошибка уходит в Sentry
 * (`captureException`) и пробрасывается дальше, повторы и состояние failed остаются за Bull.
 *
 * Спанов трассировки нет, поэтому только само событие говорит, какая очередь и какая задача упали: оно несёт тег
 * `queue.name` (имя очереди) и контекст `job` — `id`, `name` (имя именованного обработчика Bull) и `attemptsMade` (сколько
 * попыток уже сделано). Данные задачи (`job.data`) в событие не попадают: категория `queues` в `dataCollection` выключена.
 *
 * Спанов `queue.publish` / `queue.process`, продолжения trace и полей `_sentryTrace` / `_sentryBaggage` /
 * `_sentryPublishedAt` в данных задачи нет: модуль не трассирует, продюсеру обёртка не нужна.
 */
import * as Sentry from '@sentry/bun'
import type Queue from 'bull'

export async function withSentryConsumer<T, R>(queueName: string, job: Queue.Job<T>, fn: () => Promise<R>): Promise<R> {
  try {
    return await fn()
  } catch (error) {
    Sentry.captureException(error, {
      tags: { 'queue.name': queueName },
      contexts: { job: { id: job.id, name: job.name, attemptsMade: job.attemptsMade } },
    })
    throw error
  }
}
