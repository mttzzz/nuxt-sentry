import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/* Временные каталоги тестов — под `.tmp/` корня пакета (в .gitignore), не в системном tmp. */
const TMP_ROOT = fileURLToPath(new URL('../../../.tmp', import.meta.url))

export async function makeTmpDir(prefix: string): Promise<string> {
  await mkdir(TMP_ROOT, { recursive: true })
  return mkdtemp(join(TMP_ROOT, `${prefix}-`))
}

/* Каталог вне дерева пакета: поиск зависимостей Node идёт вверх по предкам, и `node_modules` пакета подмешался бы в тест. */
export async function makeIsolatedTmpDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `nuxt-sentry-${prefix}-`))
}

export async function removeTmpDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true })
}
