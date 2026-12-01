import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { beforeAll, describe, expect, it } from 'vitest'

/*
 * Интеграции, рисующие спаны, на настоящем Sentry 11 под Bun: подписан ли кто-нибудь на канал `postgres:query`. Пока
 * подписчик есть, postgres ≥ 4 строит контекст каждого запроса, а интеграция PostgresJs разбирает его текст — даже когда
 * спан не пишется (замер: шапка utils/server-init-options.ts). Трассировки в модуле нет, и Bun-SDK без опций трассировки
 * сам их не добавляет; фикстура поднимает `Sentry.init` с опциями модуля отдельным процессом и смотрит, что вышло.
 */

interface Outcome {
  integrations: string[]
  subscribed: boolean
  probeCaptured: boolean
  channelWarningCaptured: boolean
}

const FIXTURE = fileURLToPath(new URL('../fixtures/sentry-traffic/server-postgres-channel.ts', import.meta.url))
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))

function run(): Outcome {
  const proc = spawnSync(process.versions.bun ? process.execPath : 'bun', [FIXTURE], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60_000,
  })
  if (proc.status !== 0) {
    throw new Error(`Фикстура упала (status=${String(proc.status)}): ${proc.stderr.slice(-2000)}`)
  }
  return JSON.parse(proc.stdout) as Outcome
}

let outcome: Outcome

beforeAll(() => {
  outcome = run()
})

describe('канал postgres:query и интеграции, рисующие спаны', () => {
  it('PostgresJs и Redis не стоят: Sentry.init модуля не включает трассировку', () => {
    expect(outcome.integrations).not.toContain('PostgresJs')
    expect(outcome.integrations).not.toContain('Redis')
  })

  it('на канал никто не подписан — postgres не строит контекст запроса', () => {
    expect(outcome.subscribed).toBe(false)
  })
})

describe('предупреждение Sentry про инъекцию диагностических каналов на Bun (11.12+)', () => {
  /* Решение: принять, не гасить. Bun 1.4 не умеет инжект во время работы (нет Module.registerHooks), поэтому строка в
     stderr будет всегда; важно, что она не становится issue в Sentry. */
  it('обычный console.warn становится событием (контроль), а предупреждение про каналы — нет', () => {
    expect(outcome.probeCaptured).toBe(true)
    expect(outcome.channelWarningCaptured).toBe(false)
  })
})
