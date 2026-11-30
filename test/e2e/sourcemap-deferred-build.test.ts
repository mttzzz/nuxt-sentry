import { spawn, spawnSync } from 'node:child_process'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { mkdirSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import type { ClientRequest } from 'node:http'
import { type AddressInfo, createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { buildNuxt, loadNuxt } from '@nuxt/kit'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { makeTmpDir, removeTmpDir } from '../unit/helpers/tmp-dir'
import { waitForFile, waitForProcessEnd, isAlive } from './helpers/detached-process'
import { type FakeSentry, startFakeSentry } from './helpers/fake-sentry'

/*
 * Настоящая production-сборка с SENTRY_DEFERRED_UPLOAD_FILE против поддельного Sentry: сборка в Sentry не ходит, карты
 * грузит отдельный процесс, а в `.output` карт нет. Парная к sourcemap-build.test.ts (тот же сценарий в обычном режиме).
 */

const rootDir = fileURLToPath(new URL('../fixtures/sourcemaps-deferred', import.meta.url))
const outputDir = join(rootDir, '.output')
const uploaderCli = fileURLToPath(new URL('../../src/runtime/sourcemap-upload-cli.js', import.meta.url))

const TOKEN = 'sntrys_e2e_deferred_token'
const RELEASE = 'e2e-deferred-release'

/* `.map` и его сжатые копии (compressPublicAssets кладёт `.map.gz`/`.map.br` рядом). */
const MAP_FILE = /\.map(?:\.(?:gz|br|zst))?$/u

const originalCwd = process.cwd()
let fake: FakeSentry
let tmpDir: string
let manifestFile: string
let clientDir: string
let outputFiles: string[] = []
/* Запросы к поддельному Sentry, сделанные процессом самой сборки (этим), а не загрузчиком. */
let buildRequests: string[] = []
/* Те же перехватчики видят запрос этого процесса — иначе пустой `buildRequests` ничего бы не доказывал. */
let controlRequests: string[] = []

interface Recorder {
  requests: string[]
  stop: () => void
}

/*
 * Исходящие запросы ЭТОГО процесса к loopback: `fetch` (undici) и `node:http`. Загрузчик — отдельный процесс, этих каналов
 * не касается, поэтому по ним видно ровно то, что сделала сама сборка.
 */
function recordLoopbackRequests(): Recorder {
  const requests: string[] = []
  function onFetch(message: unknown): void {
    const { request } = message as { request: { origin: string; method: string; path: string } }
    if (request.origin.includes('127.0.0.1')) {
      requests.push(`${request.method} ${request.path}`)
    }
  }
  function onHttp(message: unknown): void {
    const { request } = message as { request: ClientRequest }
    if (String(request.getHeader('host') ?? request.host).includes('127.0.0.1')) {
      requests.push(`${request.method} ${request.path}`)
    }
  }
  subscribe('undici:request:create', onFetch)
  subscribe('http.client.request.start', onHttp)
  return {
    requests,
    stop() {
      unsubscribe('undici:request:create', onFetch)
      unsubscribe('http.client.request.start', onHttp)
    },
  }
}

/* Окружение ручного запуска: ни SENTRY_URL, ни SENTRY_RELEASE — их берут из манифеста. */
function manualEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'production', SENTRY_AUTH_TOKEN: TOKEN }
  delete env.SENTRY_URL
  delete env.SENTRY_RELEASE
  delete env.SENTRY_DEFERRED_UPLOAD_FILE
  return { ...env, ...overrides }
}

async function runCli(
  runtime: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; output: string }> {
  const child = spawn(runtime, [uploaderCli, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', (chunk: Buffer) => {
    output += String(chunk)
  })
  child.stderr.on('data', (chunk: Buffer) => {
    output += String(chunk)
  })
  const closed = Promise.withResolvers<number | null>()
  child.on('close', (code) => {
    closed.resolve(code)
  })
  return { code: await closed.promise, output }
}

/* JS-файлы каталога клиентской сборки Vite (относительно него). */
async function clientScripts(): Promise<string[]> {
  const files = await readdir(clientDir, { recursive: true })
  return files.filter((file) => file.endsWith('.js'))
}

/* Запросы к поддельному Sentry с таким методом и концом пути (`/releases/` — создание релиза, а не его deploy). */
function count(method: string, pathEnd: string): number {
  return fake.requests.filter((seen) => seen.method === method && seen.url.endsWith(pathEnd)).length
}

/* Свободный порт loopback. */
async function freePort(): Promise<number> {
  const probe = createServer()
  const listening = Promise.withResolvers<void>()
  probe.listen(0, '127.0.0.1', () => {
    listening.resolve()
  })
  await listening.promise
  const { port } = probe.address() as AddressInfo
  const closed = Promise.withResolvers<void>()
  probe.close(() => {
    closed.resolve()
  })
  await closed.promise
  return port
}

/*
 * Собранный сервер (`.output/server/index.mjs`) на свободном порту: статус ответа на каждый путь. Sentry выключен
 * (SENTRY_DISABLED): боевой DSN в сборке — не повод слать события из теста.
 */
async function statusesFromBuiltServer(paths: string[]): Promise<number[]> {
  const port = await freePort()
  const server = spawn(process.execPath, [join(outputDir, 'server', 'index.mjs')], {
    env: { ...process.env, NODE_ENV: 'production', PORT: String(port), NITRO_HOST: '127.0.0.1', SENTRY_DISABLED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  function collect(chunk: Buffer): void {
    output += String(chunk)
  }
  server.stdout.on('data', collect)
  server.stderr.on('data', collect)
  const exited = Promise.withResolvers<void>()
  server.on('exit', () => {
    exited.resolve()
  })
  try {
    const base = `http://127.0.0.1:${String(port)}`
    let up = false
    for (let attempt = 0; attempt < 100 && !up; attempt += 1) {
      up = await fetch(`${base}/`).then(
        () => true,
        () => false,
      )
      if (!up) {
        await sleep(100)
      }
    }
    if (!up) {
      throw new Error(`сервер не поднялся за 10 с:\n${output}`)
    }
    return await Promise.all(
      paths.map(async (path) => {
        const response = await fetch(`${base}${path}`)
        return response.status
      }),
    )
  } finally {
    server.kill()
    await exited.promise
  }
}

/*
 * Загрузчик наследует текущий каталог сборки, а `release set-commits --auto` берёт репозиторий и коммит из git этого каталога.
 * Чтобы прогон не зависел от того, где лежит пакет (клон с историей, мелкий клон CI, архив без .git), сборка идёт из
 * одноразового репозитория с одним коммитом и remote origin.
 */
function enterThrowawayRepo(): void {
  const repo = join(tmpDir, 'repo')
  mkdirSync(repo, { recursive: true })
  function git(...args: string[]): void {
    const { status, stderr } = spawnSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.test', ...args], {
      cwd: repo,
      encoding: 'utf8',
    })
    if (status !== 0) {
      throw new Error(`git ${args.join(' ')}: ${stderr}`)
    }
  }
  git('init', '-q')
  git('remote', 'add', 'origin', 'https://github.com/e2e/fixture.git')
  git('commit', '--allow-empty', '-qm', 'init')
  process.chdir(repo)
}

beforeAll(async () => {
  fake = await startFakeSentry()
  tmpDir = await makeTmpDir('e2e-deferred')
  manifestFile = join(tmpDir, 'upload', 'manifest.json')
  enterThrowawayRepo()
  vi.stubEnv('NODE_ENV', 'production')
  vi.stubEnv('SENTRY_AUTH_TOKEN', TOKEN)
  vi.stubEnv('SENTRY_URL', fake.url)
  vi.stubEnv('SENTRY_RELEASE', RELEASE)
  vi.stubEnv('SENTRY_DEFERRED_UPLOAD_FILE', manifestFile)

  const nuxt = await loadNuxt({ cwd: rootDir, dev: false })
  clientDir = join(nuxt.options.buildDir, 'dist', 'client')
  /* Как `nuxi build`: каталог сборки не наследует чанки прошлых прогонов (загрузчик грузит всё, что лежит в нём). */
  await rm(join(nuxt.options.buildDir, 'dist'), { recursive: true, force: true })
  const recorder = recordLoopbackRequests()
  try {
    await buildNuxt(nuxt)
  } finally {
    recorder.stop()
    await nuxt.close()
  }
  buildRequests = recorder.requests

  const control = recordLoopbackRequests()
  await fetch(`${fake.url}/api/0/control/`)
  control.stop()
  controlRequests = control.requests

  await waitForFile(`${manifestFile}.exit`)
  outputFiles = await readdir(outputDir, { recursive: true })
}, 300_000)

afterAll(async () => {
  process.chdir(originalCwd)
  vi.unstubAllEnvs()
  await fake?.close()
  if (tmpDir) {
    await removeTmpDir(tmpDir)
  }
})

describe('production-сборка с SENTRY_DEFERRED_UPLOAD_FILE', () => {
  it('сборка собралась: клиентские чанки и серверный бандл на месте', () => {
    expect(outputFiles.some((file) => file.startsWith('public/_nuxt/') && file.endsWith('.js'))).toBe(true)
    expect(outputFiles.some((file) => file.startsWith('server/'))).toBe(true)
  })

  it('сама сборка не сделала ни одного запроса к Sentry (перехватчик при этом работает)', () => {
    expect(controlRequests).toEqual(['GET /api/0/control/'])
    expect(buildRequests).toEqual([])
  })

  it('в .output нет ни одного .map — ни публичного (образ, CDN), ни серверного', () => {
    expect(outputFiles.filter((file) => MAP_FILE.test(file))).toEqual([])
  })

  it('сервер не знает карт: в списке его публичных файлов их нет (иначе в серверном бандле остались бы мёртвые записи)', async () => {
    const serverFiles = outputFiles.filter((file) => file.startsWith('server/') && file.endsWith('.mjs'))
    expect(serverFiles.length).toBeGreaterThan(0)
    for (const file of serverFiles) {
      expect(await readFile(join(outputDir, file), 'utf8'), file).not.toMatch(/["']\/_nuxt\/[^"']+\.map["']/u)
    }
  })

  it('собранный сервер поднимается: чанк отдаёт (200), а карту — нет (404)', async () => {
    const chunk = outputFiles.find((file) => file.startsWith('public/_nuxt/') && file.endsWith('.js'))
    expect(chunk).toBeDefined()
    const url = `/${(chunk ?? '').replace(/^public\//u, '')}`

    expect(await statusesFromBuiltServer([url, `${url}.map`])).toEqual([200, 404])
  })

  it('карты на месте — в каталоге клиентской сборки Vite, откуда их читает загрузчик', async () => {
    const files = await readdir(clientDir, { recursive: true })
    const scripts = files.filter((file) => file.endsWith('.js'))
    expect(scripts.length).toBeGreaterThan(0)
    for (const script of scripts) {
      expect(files, script).toContain(`${script}.map`)
    }
  })

  it('карты hidden, хотя в фикстуре sourcemap.client: true: чанки без комментария sourceMappingURL', async () => {
    const scripts = await clientScripts()
    for (const script of scripts) {
      expect(await readFile(join(clientDir, script), 'utf8'), script).not.toMatch(/\/\/# sourceMappingURL=/u)
    }
  })

  it('чанки в каталоге сборки уже проштампованы debug-id (`upload: false` штампует выданные файлы), карта чанку не противоречит', async () => {
    const scripts = await clientScripts()
    for (const script of scripts) {
      const code = await readFile(join(clientDir, script), 'utf8')
      const stamped = /\/\/# debugId=([0-9a-f-]{36})/u.exec(code)?.[1]
      const injected = /sentry-dbid-([0-9a-f-]{36})/u.exec(code)?.[1]
      expect(stamped, script).toBeDefined()
      expect(stamped, script).toBe(injected)
      /*
       * Карту плагин штампует в `generateBundle`, и только когда она лежит в бандле строкой: у Rolldown (Vite 8) часть карт
       * (замер: карта самого большого чанка) остаётся без `debug_id`. Загрузчик берёт id из чанка и сам дописывает его
       * карте при загрузке, так что для Sentry это не важно; здесь проверяется только, что готовый штамп — тот же, что в чанке.
       */
      const map = JSON.parse(await readFile(join(clientDir, `${script}.map`), 'utf8')) as { debug_id?: string }
      expect(map.debug_id ?? stamped, script).toBe(stamped)
    }
  })

  it('загрузчик запущен в фоне и отработал: `.pid` — число, `.exit` — 0, в журнале итог, процесса уже нет', async () => {
    const pidText = await readFile(`${manifestFile}.pid`, 'utf8')
    const pid = Number(pidText.trim())
    expect(Number.isInteger(pid) && pid > 0).toBe(true)
    expect(await readFile(`${manifestFile}.exit`, 'utf8')).toBe('0\n')
    expect(await readFile(`${manifestFile}.log`, 'utf8')).toMatch(
      /готово за [\d.]+ с: файлов в сборке \d+, карт загружено [1-9]/u,
    )
    await waitForProcessEnd(pid)
    expect(isAlive(pid)).toBe(false)
  })

  it('Sentry получил от загрузчика release (create, deploy) и артефакт-бандл (chunk-upload, assemble) — по одному разу', () => {
    expect(count('POST', '/releases/')).toBe(1)
    expect(count('POST', `/releases/${RELEASE}/deploys/`)).toBe(1)
    expect(count('GET', '/chunk-upload/')).toBe(1)
    expect(count('POST', '/artifactbundle/assemble/')).toBe(1)
  })

  it('манифест: поля контракта, пути абсолютные, токена нет ни в нём, ни в журнале', async () => {
    const raw = await readFile(manifestFile, 'utf8')
    expect(JSON.parse(raw)).toEqual({
      version: 1,
      org: 'pushka-biz',
      project: 'fixture-sourcemaps-deferred',
      release: { name: RELEASE, setCommits: { auto: true, ignoreMissing: true }, deploy: { env: 'production' } },
      url: fake.url,
      dirs: [clientDir],
    })
    expect(raw).not.toContain(TOKEN)
    expect(await readFile(`${manifestFile}.log`, 'utf8')).not.toContain(TOKEN)
  })
})

describe('bin nuxt-sentry-upload: ручной перезапуск по манифесту', () => {
  it('Node: загружает снова, адрес Sentry и релиз берёт из манифеста, код 0', async () => {
    const before = count('POST', '/artifactbundle/assemble/')

    const { code, output } = await runCli(process.execPath, [manifestFile], manualEnv())

    expect(code, output).toBe(0)
    expect(output).toMatch(/готово за [\d.]+ с/u)
    expect(count('POST', '/artifactbundle/assemble/')).toBe(before + 1)
  })

  const bun = spawnSync('bun', ['--version'])
  it.skipIf(bun.status !== 0)('Bun: то же', async () => {
    const before = count('POST', '/artifactbundle/assemble/')

    const { code, output } = await runCli('bun', [manifestFile], manualEnv())

    expect(code, output).toBe(0)
    expect(count('POST', '/artifactbundle/assemble/')).toBe(before + 1)
  })

  it('set-commits упал (в организации нет интеграции репозитория): код 0, одна строка в журнале, release доведён до finalize и deploy', async () => {
    const before = {
      assemble: count('POST', '/artifactbundle/assemble/'),
      deploys: count('POST', `/releases/${RELEASE}/deploys/`),
      puts: count('PUT', `/releases/${RELEASE}/`),
    }
    fake.setNoRepos(true)
    let result: { code: number | null; output: string }
    try {
      result = await runCli(process.execPath, [manifestFile], manualEnv())
    } finally {
      fake.setNoRepos(false)
    }
    const { code, output } = result

    expect(code, output).toBe(0)
    expect(output.split('\n').filter((line) => line.includes('set-commits не прошёл'))).toHaveLength(1)
    expect(output).not.toMatch(/ошибка:/u)
    expect(output).toMatch(/готово за [\d.]+ с/u)
    expect(count('POST', '/artifactbundle/assemble/')).toBe(before.assemble + 1)
    /* Без коммитов у release один PUT (finalize), а не два (set-commits и finalize). */
    expect(count('PUT', `/releases/${RELEASE}/`)).toBe(before.puts + 1)
    expect(count('POST', `/releases/${RELEASE}/deploys/`)).toBe(before.deploys + 1)
  })

  it('без SENTRY_AUTH_TOKEN в окружении — 2, в Sentry не ходит', async () => {
    const before = fake.requests.length

    const { code, output } = await runCli(process.execPath, [manifestFile], manualEnv({ SENTRY_AUTH_TOKEN: undefined }))

    expect(code, output).toBe(2)
    expect(output).toContain('нет SENTRY_AUTH_TOKEN')
    expect(fake.requests).toHaveLength(before)
  })

  it('без манифеста — 2', async () => {
    const { code, output } = await runCli(process.execPath, [join(tmpDir, 'нет.json')], manualEnv())
    expect(code, output).toBe(2)
  })

  it('карт в каталоге нет — 1: загружать нечего', async () => {
    const empty = join(tmpDir, 'empty-client')
    const manifest = join(tmpDir, 'empty-manifest.json')
    await mkdir(empty, { recursive: true })
    await writeFile(
      manifest,
      JSON.stringify({ version: 1, org: 'pushka-biz', project: 'p', url: fake.url, dirs: [empty] }),
    )

    const { code, output } = await runCli(process.execPath, [manifest], manualEnv())

    expect(code, output).toBe(1)
    expect(output).toMatch(/карты не загружены/u)
  })
})
