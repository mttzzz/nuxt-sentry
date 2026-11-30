import { defineHandler } from 'nuxt/server'

/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-member-access -- типы серверных авто-импортов Nitro 3 лежат в tsconfig.server.json, а lint читает общий tsconfig playground */

/* Smoke: использует все auto-imported helpers — проверяет, что nuxi prepare
   корректно генерирует типы и runtime подцепляет наши auto-imports. */
export default defineHandler(() => {
  const log = createLogger('smoke')
  log.info('smoke endpoint hit')
  return { ok: true }
})
/* oxlint-enable typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-member-access */
