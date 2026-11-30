import MyModule from '../../../src/module'

/* Сборка с отдельной загрузкой карт (SENTRY_DEFERRED_UPLOAD_FILE): SPA, клиентские карты `visible` — модуль сам переводит их в
   `hidden`. Отдельная от `sourcemaps` фикстура: e2e обоих режимов идут параллельно и не делят ни `.output`, ни каталог сборки. */
export default defineNuxtConfig({
  modules: [MyModule],
  ssr: false,
  sourcemap: { client: true },
  runtimeConfig: {
    testMode: true,
  },
  compatibilityDate: '2025-10-25',
  sentry: {
    dsn: 'https://test-key@o0.ingest.sentry.io/9999',
    project: 'fixture-sourcemaps-deferred',
    cachePrefix: 'fixture-sourcemaps-deferred-cache:',
  },
})
