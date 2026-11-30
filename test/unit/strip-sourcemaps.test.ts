import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { stripClientSourcemaps, stripServerSourcemaps } from '../../src/strip-sourcemaps'
import { makeTmpDir, removeTmpDir } from './helpers/tmp-dir'

/*
 * Карты в образе — мёртвый груз: серверные чистит хук `compiled`, клиентские (только в режиме отдельной загрузки) — там же и
 * раньше, на nitro:build:public-assets. Карта — `.map` и сжатые копии `.map.gz`/`.map.br`/`.map.zst`.
 */
let dir: string

beforeEach(async () => {
  dir = await makeTmpDir('strip-maps')
})

afterEach(async () => {
  await removeTmpDir(dir)
})

async function touch(...parts: string[]): Promise<void> {
  const path = join(dir, ...parts)
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, 'x')
}

describe('stripClientSourcemaps', () => {
  it('убирает карты и их сжатые копии на любой глубине; остальные файлы целы', async () => {
    await touch('_nuxt', 'entry.js')
    await touch('_nuxt', 'entry.js.map')
    await touch('_nuxt', 'entry.js.map.gz')
    await touch('_nuxt', 'entry.js.map.br')
    await touch('_nuxt', 'entry.js.map.zst')
    await touch('_nuxt', 'deep', 'chunk.mjs.map')
    await touch('_nuxt', 'deep', 'chunk.mjs')
    await touch('_nuxt', 'style.css')
    await touch('_nuxt', 'sitemap.xml')
    await touch('_nuxt', 'roadmap.js')

    expect(await stripClientSourcemaps(dir)).toBe(5)

    const left = await readdir(dir, { recursive: true })
    expect(left.toSorted()).toEqual(
      [
        '_nuxt',
        '_nuxt/deep',
        '_nuxt/deep/chunk.mjs',
        '_nuxt/entry.js',
        '_nuxt/roadmap.js',
        '_nuxt/sitemap.xml',
        '_nuxt/style.css',
      ].toSorted(),
    )
  })

  it('нет каталога или карт — 0 и без ошибки', async () => {
    expect(await stripClientSourcemaps(join(dir, 'нет-такого'))).toBe(0)
    await touch('a.js')
    expect(await stripClientSourcemaps(dir)).toBe(0)
  })
})

describe('stripServerSourcemaps', () => {
  it('чистит .output/server и не заходит в .output/public', async () => {
    await touch('.output', 'server', 'chunks', 'nitro.mjs')
    await touch('.output', 'server', 'chunks', 'nitro.mjs.map')
    await touch('.output', 'public', '_nuxt', 'entry.js.map')

    expect(await stripServerSourcemaps(dir)).toBe(1)

    expect(await readdir(join(dir, '.output', 'server', 'chunks'))).toEqual(['nitro.mjs'])
    expect(await readdir(join(dir, '.output', 'public', '_nuxt'))).toEqual(['entry.js.map'])
  })
})
