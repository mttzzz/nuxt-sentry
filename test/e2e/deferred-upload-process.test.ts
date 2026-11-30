import { existsSync } from 'node:fs'
import { readFile, readlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { buildUploadManifest, startDeferredUpload } from '../../src/sourcemap-plugin'
import { makeTmpDir, removeTmpDir } from '../unit/helpers/tmp-dir'
import { isAlive, waitForFile } from './helpers/detached-process'

/*
 * Запуск загрузчика настоящим процессом: что видит тот, кто ждёт `.exit` и читает `.pid`, и почему шаг CI не повиснет на
 * трубе. Загрузчик здесь — скрипт-пустышка, который пишет в stdout и stderr, держится 1,5 с и выходит с кодом 3.
 */

let dir: string
let file: string
let script: string

beforeEach(async () => {
  dir = await makeTmpDir('upload-process')
  file = join(dir, 'manifest.json')
  script = join(dir, 'uploader.mjs')
  await writeFile(
    script,
    [
      "import { writeFileSync } from 'node:fs'",
      "import { setTimeout as sleep } from 'node:timers/promises'",
      "console.log('uploader out')",
      "console.error('uploader err')",
      "writeFileSync(process.argv[2] + '.argv', JSON.stringify(process.argv.slice(2)))",
      'await sleep(1500)',
      'process.exit(3)',
    ].join('\n'),
  )
})

afterEach(async () => {
  await removeTmpDir(dir)
})

const manifest = buildUploadManifest({ org: 'o', project: 'p', release: undefined }, undefined, ['/abs/client'])

function logger() {
  return { info: vi.fn(), warn: vi.fn() }
}

async function waitForExitFile(): Promise<void> {
  await waitForFile(`${file}.exit`)
}

async function readPid(): Promise<number> {
  const raw = await readFile(`${file}.pid`, 'utf8')
  return Number(raw.trim())
}

describe('startDeferredUpload: настоящий фоновый процесс', () => {
  it('возвращается сразу; загрузчик живёт дальше, по окончании обёртка пишет его код выхода в `.exit`', async () => {
    const log = logger()
    const startedAt = Date.now()

    startDeferredUpload({ file, manifest, uploaderFile: script, logger: log })

    expect(Date.now() - startedAt).toBeLessThan(1000)
    expect(existsSync(`${file}.exit`)).toBe(false)
    const pid = await readPid()
    expect(isAlive(pid)).toBe(true)
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining(`pid ${String(pid)}`))

    await waitForExitFile()
    expect(await readFile(`${file}.exit`, 'utf8')).toBe('3\n')
    const output = await readFile(`${file}.log`, 'utf8')
    expect(output).toContain('uploader out')
    expect(output).toContain('uploader err')
  })

  it('загрузчик получает рантайм сборки, свой файл и манифест — `$0 $1 $2` обёртки', async () => {
    startDeferredUpload({ file, manifest, uploaderFile: script, logger: logger() })

    await waitForExitFile()
    expect(JSON.parse(await readFile(`${file}.argv`, 'utf8'))).toEqual([file])
  })

  it.skipIf(process.platform !== 'linux')(
    'stdout и stderr не наследуются (иначе шаг CI ждал бы закрытия трубы): fd 1 и 2 — журнал, fd 0 — /dev/null; отдельная сессия',
    async () => {
      startDeferredUpload({ file, manifest, uploaderFile: script, logger: logger() })
      const pid = await readPid()

      expect(await readlink(`/proc/${String(pid)}/fd/0`)).toBe('/dev/null')
      expect(await readlink(`/proc/${String(pid)}/fd/1`)).toBe(`${file}.log`)
      expect(await readlink(`/proc/${String(pid)}/fd/2`)).toBe(`${file}.log`)
      /* Сессия — поле 6 в /proc/PID/stat (после имени в скобках): процесс — лидер своей сессии, терминал и группа сборки его не касаются. */
      const stat = await readFile(`/proc/${String(pid)}/stat`, 'utf8')
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      expect(Number(fields[3])).toBe(pid)

      await waitForExitFile()
    },
  )

  it('рантайм не найден: обёртка пишет 127 — ждущий видит провал, а не вечное ожидание', async () => {
    startDeferredUpload({
      file,
      manifest,
      uploaderFile: script,
      runtime: join(dir, 'нет-такого-рантайма'),
      logger: logger(),
    })

    await waitForExitFile()
    expect(await readFile(`${file}.exit`, 'utf8')).toBe('127\n')
    expect(await readFile(`${file}.log`, 'utf8')).toMatch(/not found|No such file/iu)
  })

  it('журнал дописывается: прежние строки остаются', async () => {
    await writeFile(`${file}.log`, 'прошлый запуск\n')

    startDeferredUpload({ file, manifest, uploaderFile: script, logger: logger() })

    await waitForExitFile()
    const output = await readFile(`${file}.log`, 'utf8')
    expect(output.startsWith('прошлый запуск\n')).toBe(true)
    expect(output).toContain('uploader out')
  })
})
