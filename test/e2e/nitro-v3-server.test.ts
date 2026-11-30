import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, readdir, rm } from 'node:fs/promises'
import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

/*
 * Смоук серверной сборки на Nuxt 4.7 + Nitro 3: playground собирается из закоммиченного `dist` модуля (как его получит
 * потребитель), собранный сервер поднимается под Bun, а вместо Sentry — приёмник конвертов на localhost (DSN указывает
 * на него; настоящий DSN и сеть не нужны). Прогон для каждого сборщика Nitro 3: rolldown (по умолчанию) и bun.
 *
 * Что проверяется: init Sentry — первый импорт entry и исполняется раньше кода приложения; ошибка обработчика через хук
 * `error` доходит до приёмника с контекстом запроса и client-IP; 4xx не шлётся; logger.error заводит issue; tunnel
 * форвардит envelope клиента, обогащая его IP.
 *
 * Часы настоящие: сервер — подпроцесс, а конверт доезжает до приёмника по сети асинхронно; сигнала доставки, на который
 * можно было бы подписаться, у SDK нет, поэтому ожидание — опрос приёмника с потолком (waitFor).
 */

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const PLAYGROUND = join(ROOT, 'playground')
const NUXT_BIN = join(ROOT, 'node_modules', 'nuxt', 'bin', 'nuxt.mjs')
const RELEASE = 'smoke-release'
const BUILD_TIMEOUT_MS = 240_000
const WAIT_MS = 20_000
const POLL_MS = 100

vi.setConfig({ testTimeout: WAIT_MS + 10_000, hookTimeout: BUILD_TIMEOUT_MS + 60_000 })

interface SentryEvent {
  release?: string
  message?: string
  user?: { ip_address?: string; id?: string }
  tags?: Record<string, string>
  extra?: Record<string, unknown>
  exception?: { values?: { type?: string; value?: string; mechanism?: { type?: string; handled?: boolean } }[] }
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, ms)
  return promise
}

/* Envelope: строка заголовка, затем пары «заголовок item, payload item» (Sentry envelope spec). Нужны только event-items. */
function eventsOf(raw: string): SentryEvent[] {
  const lines = raw.split('\n').filter(Boolean)
  const found: SentryEvent[] = []
  for (let index = 1; index + 1 < lines.length; index += 2) {
    const header = JSON.parse(lines[index] ?? '{}') as { type?: string }
    if (header.type === 'event') {
      found.push(JSON.parse(lines[index + 1] ?? '{}') as SentryEvent)
    }
  }
  return found
}

/*
 * Приёмник конвертов: то, что SDK сервера и tunnel шлют по DSN, оседает в `events`. Ключ в DSN — только `\w` (`smokekey`,
 * не `smoke-key`): иначе SDK отвергает DSN («Invalid Sentry Dsn») и молча не шлёт ничего.
 */
async function startIngest(events: SentryEvent[]): Promise<{ server: Server; port: number }> {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
    })
    request.on('end', () => {
      events.push(...eventsOf(Buffer.concat(chunks).toString('utf8')))
      response.setHeader('content-type', 'application/json')
      response.end('{}')
    })
  })
  const listening = Promise.withResolvers<void>()
  server.listen(0, '127.0.0.1', () => {
    listening.resolve()
  })
  await listening.promise
  return { server, port: (server.address() as AddressInfo).port }
}

async function closeServer(server: Server): Promise<void> {
  const closed = Promise.withResolvers<void>()
  server.close(() => {
    closed.resolve()
  })
  server.closeAllConnections()
  await closed.promise
}

async function freePort(): Promise<number> {
  const { server, port } = await startIngest([])
  await closeServer(server)
  return port
}

async function waitFor<T>(
  find: () => T | undefined | Promise<T | undefined>,
  what: string,
  log: () => string,
): Promise<T> {
  const deadline = Date.now() + WAIT_MS
  while (Date.now() < deadline) {
    const found = await find()
    if (found !== undefined) {
      return found
    }
    await sleep(POLL_MS)
  }
  throw new Error(`не дождались: ${what}\n--- лог сервера:\n${log()}`)
}

/* Сборка Nitro bun-сборщиком требует Bun как рантайм всей сборки Nuxt (`bun --bun`); rolldown собирается под Node, как у потребителей. */
async function buildPlayground(builder: string, outputDir: string, dsn: string): Promise<void> {
  const [command, args] =
    builder === 'bun'
      ? (['bun', ['--bun', NUXT_BIN, 'build', PLAYGROUND]] as const)
      : ([process.execPath, [NUXT_BIN, 'build', PLAYGROUND]] as const)
  const child = spawn(command, args, {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      NUXT_TELEMETRY_DISABLED: '1',
      SENTRY_RELEASE: RELEASE,
      SENTRY_AUTH_TOKEN: '',
      SENTRY_DISABLED: '',
      NUXT_TEST_MODE: '',
      PLAYGROUND_SENTRY_DSN: dsn,
      PLAYGROUND_NITRO_BUILDER: builder,
      PLAYGROUND_OUTPUT_DIR: outputDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8')
  })
  child.stderr.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8')
  })
  const exited = Promise.withResolvers<number | null>()
  child.on('exit', (code) => {
    exited.resolve(code)
  })
  const code = await exited.promise
  if (code !== 0) {
    throw new Error(`сборка playground (${builder}) упала (код ${String(code)}):\n${output.slice(-4000)}`)
  }
}

describe.each(['rolldown', 'bun'])('серверная сборка Nitro 3, сборщик %s', (builder) => {
  const outputDir = join(ROOT, '.tmp', `nitro-v3-${builder}`)
  const events: SentryEvent[] = []
  let ingest: Server | undefined
  let app: ChildProcess | undefined
  let base = ''
  let appLog = ''
  let appExited = false

  function log(): string {
    return appLog
  }
  function loggerEvents(): SentryEvent[] {
    return events.filter((candidate) => candidate.tags?.source === 'playground')
  }

  /* Отправляет заведомо уходящее событие (logger.error) и ждёт его: всё, что сервер отправил раньше, к этому моменту доехало. */
  async function drain(): Promise<SentryEvent> {
    const before = loggerEvents().length
    await fetch(`${base}/api/__log-error`)
    return waitFor(
      () => (loggerEvents().length > before ? loggerEvents().at(-1) : undefined),
      'событие logger.error',
      log,
    )
  }

  beforeAll(async () => {
    await rm(outputDir, { recursive: true, force: true })
    const started = await startIngest(events)
    ingest = started.server
    await buildPlayground(builder, outputDir, `http://smokekey@127.0.0.1:${String(started.port)}/42`)

    const port = await freePort()
    base = `http://127.0.0.1:${String(port)}`
    app = spawn('bun', [join(outputDir, 'server', 'index.mjs')], {
      cwd: outputDir,
      env: { ...process.env, NODE_ENV: 'production', PORT: String(port), SENTRY_DISABLED: '', NUXT_TEST_MODE: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    app.stdout?.on('data', (chunk: Buffer) => {
      appLog += chunk.toString('utf8')
    })
    app.stderr?.on('data', (chunk: Buffer) => {
      appLog += chunk.toString('utf8')
    })
    app.on('exit', () => {
      appExited = true
    })
    await waitFor(
      async () => {
        if (appExited) {
          throw new Error(`сервер завершился при старте:\n${appLog}`)
        }
        const ready = await fetch(`${base}/api/_smoke`).catch(() => null)
        return ready?.ok ? true : undefined
      },
      'старт сервера',
      log,
    )
  })

  afterAll(async () => {
    app?.kill('SIGKILL')
    if (ingest) {
      await closeServer(ingest)
    }
    await rm(outputDir, { recursive: true, force: true })
  })

  it('вывод сервера: index.mjs первым импортом берёт instrument.server.mjs, serverEntry в nitro.json — index.mjs', async () => {
    const indexSource = await readFile(join(outputDir, 'server', 'index.mjs'), 'utf8')
    expect(indexSource).toMatch(/^(?:\/\/ @bun\n)?import\s*['"]\.\/instrument\.server\.mjs['"];?/u)
    expect(existsSync(join(outputDir, 'server', 'instrument.server.mjs'))).toBe(true)
    const info = JSON.parse(await readFile(join(outputDir, 'nitro.json'), 'utf8')) as { serverEntry?: string }
    expect(info.serverEntry).toBe('server/index.mjs')
  })

  it('серверные sourcemap вычищены из вывода (хук compiled)', async () => {
    const files = await readdir(join(outputDir, 'server'), { recursive: true })
    expect(files.filter((file) => file.endsWith('.map'))).toEqual([])
  })

  it('ответы без заголовков трассировки Sentry (Server-Timing, sentry-trace, baggage): интеграция Nitro их не добавляет', async () => {
    const response = await fetch(`${base}/api/_smoke`)
    expect(response.status).toBe(200)
    for (const name of ['server-timing', 'sentry-trace', 'baggage']) {
      expect(response.headers.get(name), name).toBeNull()
    }
  })

  it('init Sentry исполнился раньше кода приложения: у модуля плагина на момент исполнения Sentry уже поднят', async () => {
    const response = await fetch(`${base}/api/__probe`)
    expect(await response.json()).toEqual({ initializedAtImport: true })
  })

  it('ошибка обработчика: 500, событие в приёмнике с исходным типом, механизмом nitro, контекстом запроса и client-IP', async () => {
    const response = await fetch(`${base}/api/__throw?token=hush`, { headers: { 'x-forwarded-for': '203.0.113.50' } })
    expect(response.status).toBe(500)

    const event = await waitFor(
      () => events.find((candidate) => candidate.exception?.values?.some((value) => value.mechanism?.type === 'nitro')),
      'событие ошибки обработчика',
      log,
    )
    const [value] = event.exception?.values ?? []
    expect(value).toMatchObject({
      type: 'TypeError',
      value: 'playground __throw — should be captured by nuxt-sentry',
      mechanism: { type: 'nitro', handled: false },
    })
    expect(event.release).toBe(RELEASE)
    expect(event.tags).toMatchObject({ source: 'nitro-error-hook' })
    expect(event.extra).toMatchObject({ url: '/api/__throw', method: 'GET' })
    expect(event.user?.ip_address).toBe('203.0.113.50')
    expect(JSON.stringify(event)).not.toContain('hush')

    /*
     * Сам h3 v2 печатает необработанную ошибку в консоль, и captureConsoleIntegration заводил из этой строки второе событие
     * (две issue на одну 5xx). Два круга через приёмник: ко второму любое второе событие этой ошибки уже дошло.
     */
    await drain()
    await drain()
    const ofThrow = events.filter((candidate) => JSON.stringify(candidate.exception).includes('playground __throw'))
    expect(ofThrow).toHaveLength(1)
    expect(ofThrow[0]?.tags).toMatchObject({ source: 'nitro-error-hook' })
  })

  it('console.error(new Error) из обработчика по-прежнему даёт событие: снимается только эхо необработанной ошибки h3', async () => {
    const response = await fetch(`${base}/api/__console-error`)
    expect(response.status).toBe(200)
    const event = await waitFor(
      () =>
        events.find((candidate) =>
          candidate.exception?.values?.some((value) => value.value === 'playground console boom'),
        ),
      'событие console.error',
      log,
    )
    expect(event.exception?.values?.[0]?.mechanism).toMatchObject({ type: 'auto.core.capture_console' })
    expect(event.tags?.source).not.toBe('nitro-error-hook')
  })

  it('4xx (403 из обработчика) в Sentry не уходит', async () => {
    const forbidden = await fetch(`${base}/api/__forbidden`)
    expect(forbidden.status).toBe(403)
    await drain()
    expect(JSON.stringify(events)).not.toContain('Forbidden')
  })

  it('logger.error модуля заводит issue сам: тег source и текст `[тег] сообщение` в extra.logger', async () => {
    const event = await drain()
    expect(event.exception?.values?.[0]).toMatchObject({ type: 'Error', value: 'playground logger boom' })
    expect(event.extra).toMatchObject({ logger: '[playground] playground logger error' })
  })

  it('tunnel: envelope клиента форвардится в ingest, user.ip_address — из X-Forwarded-For', async () => {
    const envelope = [
      JSON.stringify({ event_id: 'a'.repeat(32), sent_at: new Date().toISOString() }),
      JSON.stringify({ type: 'event' }),
      JSON.stringify({ message: 'client tunnel event', level: 'error' }),
      '',
    ].join('\n')

    const response = await fetch(`${base}/api/sentry-tunnel`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-sentry-envelope', 'x-forwarded-for': '203.0.113.7' },
      body: envelope,
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 200 })

    const event = await waitFor(
      () => events.find((candidate) => candidate.message === 'client tunnel event'),
      'envelope клиента на приёмнике',
      log,
    )
    expect(event.user?.ip_address).toBe('203.0.113.7')
  })

  it('tunnel: пустое тело — 400', async () => {
    const response = await fetch(`${base}/api/sentry-tunnel`, { method: 'POST' })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Empty request body' })
  })
})
