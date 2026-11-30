import { cp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { makeIsolatedTmpDir, removeTmpDir } from './helpers/tmp-dir'

interface LoadedUploader {
  loadBuildPluginCore: () => Promise<{ copy?: string }>
}

describe('loadBuildPluginCore: берёт @sentry/bundler-plugins от @sentry/vite-plugin, а не первый попавшийся', () => {
  let tree: string

  beforeEach(async () => {
    tree = await makeIsolatedTmpDir('load-core')
  })

  afterEach(async () => {
    await removeTmpDir(tree)
  })

  const uploaderSource = fileURLToPath(new URL('../../src/runtime/sourcemap-upload.js', import.meta.url))

  async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
    for (const [name, content] of Object.entries(files)) {
      await mkdir(join(root, name, '..'), { recursive: true })
      await writeFile(join(root, name), content)
    }
  }

  const bundlerPackage = JSON.stringify({
    name: '@sentry/bundler-plugins',
    type: 'module',
    exports: { './package.json': './package.json', './core': { import: './build/esm/core/index.js' } },
  })

  /* Установка как у bun/npm: загрузчик лежит в пакете nuxt-sentry, рядом — peer `@sentry/vite-plugin` со своей копией зависимости. */
  async function install(root: string, extra: Record<string, string> = {}): Promise<string> {
    const modules = join(root, 'node_modules')
    await writeFiles(modules, {
      '@mttzzz/nuxt-sentry/package.json': JSON.stringify({ name: '@mttzzz/nuxt-sentry', type: 'module' }),
      '@sentry/vite-plugin/package.json': JSON.stringify({ name: '@sentry/vite-plugin', version: '11.15.0' }),
      '@sentry/vite-plugin/node_modules/@sentry/bundler-plugins/package.json': bundlerPackage,
      '@sentry/vite-plugin/node_modules/@sentry/bundler-plugins/build/esm/core/index.js':
        "export const copy = 'vite-plugin'\n",
      '@sentry/bundler-plugins/package.json': bundlerPackage,
      '@sentry/bundler-plugins/build/esm/core/index.js': "export const copy = 'hoisted'\n",
      ...extra,
    })
    const runtime = join(modules, '@mttzzz/nuxt-sentry/dist/runtime')
    await mkdir(runtime, { recursive: true })
    await cp(uploaderSource, join(runtime, 'sourcemap-upload.js'))
    return join(runtime, 'sourcemap-upload.js')
  }

  async function loadFrom(file: string): Promise<LoadedUploader> {
    return (await import(/* @vite-ignore */ pathToFileURL(file).href)) as LoadedUploader
  }

  it('загружает копию, лежащую у @sentry/vite-plugin, даже если выше по дереву лежит другая', async () => {
    const uploader = await loadFrom(await install(tree))
    const core = await uploader.loadBuildPluginCore()
    expect(core.copy).toBe('vite-plugin')
  })

  it('без @sentry/vite-plugin в дереве — понятная ошибка, а не молчаливый запуск не того кода', async () => {
    const file = await install(tree)
    await removeTmpDir(join(tree, 'node_modules/@sentry/vite-plugin'))
    const uploader = await loadFrom(file)
    await expect(uploader.loadBuildPluginCore()).rejects.toThrow(/@sentry\/vite-plugin/u)
  })

  it("без exports['./core'].import у bundler-plugins — TypeError с путём пакета", async () => {
    const uploader = await loadFrom(
      await install(tree, {
        '@sentry/vite-plugin/node_modules/@sentry/bundler-plugins/package.json': JSON.stringify({
          name: '@sentry/bundler-plugins',
          exports: { './package.json': './package.json' },
        }),
      }),
    )
    await expect(uploader.loadBuildPluginCore()).rejects.toThrow(/exports\['\.\/core'\]\.import/u)
  })
})
