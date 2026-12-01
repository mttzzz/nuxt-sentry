import { defineTask } from 'nitro/task'

import { type Logger, createLogger } from './logger'

export interface SentryTaskMeta {
  name: string
  description: string
}

export interface SentryTaskOutcome {
  result: 'success' | 'error'
  message?: string
  [key: string]: unknown
}

interface LoggerSurface {
  error: (msg: string, ...args: unknown[]) => void
}

interface RunBodyArgs<R extends Record<string, unknown>> {
  meta: { name: string }
  run: () => Promise<R>
  logger: LoggerSurface
}

/*
 * Pure execution body — testable без Nitro/Sentry SDK.
 *
 * Error path: catch → logger.error (наш sink уходит в Sentry с тегом
 * source=task:<name>) → возвращаем { result: error, message }. Никогда не
 * пробрасываем — Nitro task runner не интегрирован с error-hook'ом.
 *
 * Спанов, trace'ов и Sentry Crons здесь нет: модуль не трассирует, а мониторинг
 * «задача не запустилась» держит планировщик проекта, не Sentry.
 */
export async function runSentryTaskBody<R extends Record<string, unknown>>({
  meta,
  run,
  logger,
}: RunBodyArgs<R>): Promise<SentryTaskOutcome> {
  try {
    const data = await run()
    return { result: 'success', ...data }
  } catch (error: unknown) {
    logger.error(`Task ${meta.name} failed`, error)
    return {
      result: 'error',
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

/*
 * Обёртка над Nitro defineTask. defineTask импортится явно из 'nitro/task' (Nitro 3; `nitro` — peer-зависимость модуля).
 * Задача лежит в `server/tasks/<имя>.ts`: `export default defineSentryTask({ ... })`.
 * Logger автоматически создан с тегом `task:<meta.name>` и приходит первым аргументом в run.
 */
export function defineSentryTask<R extends Record<string, unknown>>(opts: {
  meta: SentryTaskMeta
  run: (ctx: { logger: Logger }) => Promise<R>
}) {
  const { name, description } = opts.meta
  const logger = createLogger(`task:${name}`)
  return defineTask({
    meta: { name, description },
    async run() {
      return runSentryTaskBody({
        meta: { name },
        run: () => opts.run({ logger }),
        logger,
      })
    },
  })
}
