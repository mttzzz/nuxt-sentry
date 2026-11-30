import { mkdir, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { Nuxt } from '@nuxt/schema'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { deferredPluginOptions, setupDeferredUpload } from '../../src/sourcemap-plugin'
import { makeTmpDir, removeTmpDir } from './helpers/tmp-dir'

/* Настоящий плагин Sentry здесь не нужен: проверяется, с какими опциями его создаёт режим и что ещё режим добавляет. */
const sentryVitePlugin = vi.hoisted(() =>
  vi.fn(() => [{ name: 'sentry-vite-plugin' }, { name: 'sentry-vite-upload-staging' }]),
)
vi.mock('@sentry/vite-plugin', () => ({ sentryVitePlugin }))

const identity = { org: 'pushka-biz', project: 'fixture', release: 'rel-1' }

interface FakeNitro {
  options: { output: { publicDir: string } }
}

describe('setupDeferredUpload', () => {
  let dir: string
  let file: string
  let publicDir: string

  beforeEach(async () => {
    sentryVitePlugin.mockClear()
    dir = await makeTmpDir('setup-upload')
    file = join(dir, 'manifest.json')
    publicDir = join(dir, 'public')
    await mkdir(join(publicDir, '_nuxt'), { recursive: true })
  })

  afterEach(async () => {
    await removeTmpDir(dir)
  })

  function fakeNuxt() {
    const hook = vi.fn()
    const nuxt = { options: { sourcemap: { client: true, server: true }, vite: {} }, hook } as unknown as Nuxt
    return { nuxt, hook }
  }

  it('создаёт плагин Sentry с опциями отдельного режима и добавляет к нему свой — запуск загрузчика', () => {
    const { nuxt } = fakeNuxt()

    const plugins = setupDeferredUpload({ nuxt, file, uploaderFile: '/u.js', ...identity })

    expect(sentryVitePlugin).toHaveBeenCalledTimes(1)
    expect(sentryVitePlugin).toHaveBeenCalledWith(deferredPluginOptions(identity))
    expect(plugins.map((plugin) => plugin.name)).toEqual([
      'sentry-vite-plugin',
      'sentry-vite-upload-staging',
      '@mttzzz/nuxt-sentry:deferred-upload',
    ])
  })

  it("переводит клиентские карты в 'hidden'", () => {
    const { nuxt } = fakeNuxt()
    setupDeferredUpload({ nuxt, file, uploaderFile: '/u.js', ...identity })
    expect(nuxt.options.sourcemap.client).toBe('hidden')
  })

  it('забывает `.exit` и `.pid` прошлой сборки, чтобы ждущий не принял чужой код выхода', async () => {
    await writeFile(`${file}.exit`, '0\n')
    await writeFile(`${file}.pid`, '1\n')
    const { nuxt } = fakeNuxt()

    setupDeferredUpload({ nuxt, file, uploaderFile: '/u.js', ...identity })

    await expect(stat(`${file}.exit`)).rejects.toThrow()
    await expect(stat(`${file}.pid`)).rejects.toThrow()
  })

  it('карты уходят из .output/public сразу после копирования публичных файлов — до списка публичных файлов сервера', async () => {
    await writeFile(join(publicDir, '_nuxt', 'a.js'), 'code')
    await writeFile(join(publicDir, '_nuxt', 'a.js.map'), '{}')
    await writeFile(join(publicDir, '_nuxt', 'a.js.map.br'), '{}')
    const { nuxt, hook } = fakeNuxt()

    setupDeferredUpload({ nuxt, file, uploaderFile: '/u.js', ...identity })

    expect(hook).toHaveBeenCalledTimes(1)
    const [name, handler] = hook.mock.calls[0] as [string, (nitro: FakeNitro) => Promise<void>]
    expect(name).toBe('nitro:build:public-assets')
    await handler({ options: { output: { publicDir } } })
    expect(await readdir(join(publicDir, '_nuxt'))).toEqual(['a.js'])
  })
})
