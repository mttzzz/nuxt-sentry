import { createError, defineHandler } from 'nuxt/server'

/* Ожидаемая 4xx: хук ошибок модуля её не форвардит (смоук проверяет, что в Sentry события нет). */
export default defineHandler(() => {
  throw createError({ status: 403, statusText: 'Forbidden' })
})
