import { defineHandler } from 'nuxt/server'

/*
 * Обычный console.error(Error) из обработчика: captureConsoleIntegration заводит из него событие, и серверный beforeSend
 * его не трогает (снимается только консольное эхо необработанной ошибки h3). Проверяет смоук сборки.
 */
export default defineHandler(() => {
  // oxlint-disable-next-line no-console -- смоук проверяет именно console.error: captureConsoleIntegration должен его поймать
  console.error(new Error('playground console boom'))
  return { ok: true }
})
