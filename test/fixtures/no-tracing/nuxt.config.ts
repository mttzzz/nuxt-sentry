import MyModule from '../../../src/module'

/*
 * Потребитель без Session Replay (как kp.modmb.com): SPA (ssr: false) с клиентским плагином модуля. Без минификации:
 * тест ищет в клиентских чанках имена функций @sentry/browser и @sentry/browser-utils, а минификатор их переименовал бы.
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
    project: 'fixture-no-tracing',
    replay: false,
  },
})
