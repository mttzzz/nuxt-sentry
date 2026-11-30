import { defineHandler } from 'nuxt/server'

/* oxlint-disable typescript/no-unsafe-call, typescript/no-unsafe-member-access -- типы серверных авто-импортов Nitro 3 лежат в tsconfig.server.json, а lint читает общий tsconfig playground */

/* Логгер модуля (авто-импорт createLogger): logger.error заводит issue сам, смоук ждёт его в приёмнике конвертов. */
export default defineHandler(() => {
  createLogger('playground').error('playground logger error', new Error('playground logger boom'))
  return { ok: true }
})
/* oxlint-enable typescript/no-unsafe-call, typescript/no-unsafe-member-access */
