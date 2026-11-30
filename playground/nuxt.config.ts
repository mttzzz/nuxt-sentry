/*
 * Playground на Nuxt 4.7 + Nitro 3 (`nitro` в package.json выбирает Nitro 3). Переменные окружения нужны смоуку сборки
 * (test/e2e/nitro-v3-server.test.ts), он собирает playground из `dist` модуля, как его получит потребитель:
 *   PLAYGROUND_SENTRY_DSN     — DSN поддельного Sentry (локальный приёмник конвертов) вместо example-DSN;
 *   PLAYGROUND_NITRO_BUILDER  — сборщик сервера Nitro: rolldown (по умолчанию в Nitro 3), rollup или bun;
 *   PLAYGROUND_OUTPUT_DIR     — каталог вывода сервера вместо .output.
 */
const nitroBuilder = process.env.PLAYGROUND_NITRO_BUILDER as 'rolldown' | 'rollup' | 'bun' | undefined
const outputDir = process.env.PLAYGROUND_OUTPUT_DIR

export default defineNuxtConfig({
  modules: ['@mttzzz/nuxt-stale-deploy-guard', '@mttzzz/nuxt-sentry'],
  ssr: false,
  devtools: { enabled: true },
  runtimeConfig: {
    testMode: process.env.NUXT_TEST_MODE === '1',
  },
  compatibilityDate: 'latest',
  nitro: {
    ...(nitroBuilder ? { builder: nitroBuilder } : {}),
    ...(outputDir ? { output: { dir: outputDir } } : {}),
  },
  sentry: {
    dsn: process.env.PLAYGROUND_SENTRY_DSN ?? 'https://example@o0.ingest.sentry.io/1234567',
    project: 'playground',
    cachePrefix: 'playground-cache:',
  },
})
