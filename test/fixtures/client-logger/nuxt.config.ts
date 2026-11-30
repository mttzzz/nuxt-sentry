import MyModule from '../../../src/module'

/*
 * Сборка, как у ai.pushka.biz: SPA (ssr: false), клиентский плагин модуля и браузерный логгер в клиентском коде.
 * Без минификации: тест ищет в клиентских чанках имена экспортов @sentry/browser, а минификатор их переименовал бы.
 * На tree-shaking это не влияет — граф модулей строится и обрезается до минификации.
 */
export default defineNuxtConfig({
  modules: [MyModule],
  ssr: false,
  vite: { build: { minify: false } },
  runtimeConfig: {
    testMode: true,
  },
  compatibilityDate: '2025-10-25',
  sentry: {
    dsn: 'https://test-key@o0.ingest.sentry.io/9999',
    project: 'fixture-client-logger',
    cachePrefix: 'fixture-client-logger-cache:',
  },
})
