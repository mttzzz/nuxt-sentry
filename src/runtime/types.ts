/*
 * Модуль не включает трассировку: ни sample rate трейсов, ни `tracesSampler` в `Sentry.init` не передаются, поэтому спаны
 * и транзакции выключены и на клиенте, и на сервере (Sentry Crons и DB-спанов тоже нет). Опций трассировки, префиксов
 * маршрутов для сэмплера и префикса Redis-кеша (он нужен был только интеграции Redis, рисующей спаны) здесь нет —
 * ошибки, логгер, replay и tunnel работают как были.
 */

export interface ModuleOptions {
  /** Sentry DSN. Required. */
  dsn: string
  /** Sentry project slug — для sentryVitePlugin (sourcemap upload) и парсинга tunnel ingest URL. Required. */
  project: string
  /** Sentry org slug. Default: 'pushka-biz'. */
  org?: string
  /** Endpoint для tunnel-проксирования client → ingest. Default: '/api/sentry-tunnel'. */
  tunnelEndpoint?: string
  /**
   * Session Replay (peer `@sentry/replay`). `false` — интеграция не подключается и `@sentry/replay`
   * не попадает в клиентскую сборку вовсе (ни чанка, ни prefetch); сэмплинг-опции ниже тогда не
   * действуют. Для тарифов Sentry с малой квотой replay. Default: true.
   */
  replay?: boolean
  /** Default: 0.1 */
  replaysSessionSampleRate?: number
  /** Default: 0.1 */
  replaysOnErrorSampleRate?: number
  /**
   * Дополнительные паттерны к built-in (view-transition / stale-chunk / manifest-poll).
   * Передаются в `Sentry.init({ ignoreErrors })` как есть.
   */
  additionalIgnorePatterns?: (string | RegExp)[]
  /**
   * Если PROD-билд крутится на 127.0.0.1/localhost/0.0.0.0/::1 — не шлём события
   * в Sentry (страховка от прод-Sentry-noise из test-image'ов). Default: true.
   */
  excludeLocalhostInProd?: boolean
  /**
   * Клиентский (браузерный) Sentry. Серверный не затрагивается.
   */
  client?: {
    /**
     * Паттерны путей, на которых клиентский Sentry не работает вовсе: документ, открытый на таком пути, не вызывает
     * `Sentry.init`, не подписывается на события guard'а и не шлёт отчёты раннего inline-beacon'а. Для публичных
     * страниц, окружение которых не починить (встроенные браузеры, кошельки, приватный режим, плохая сеть) и где
     * сигнал из браузера не приводит к правке.
     *
     * Синтаксис (как routeRules Nitro, только целыми сегментами): `/clients` — ровно этот путь; `*` — один непустой
     * сегмент (`/clients/*`); `/**` в конце — префикс и всё под ним (`/clients/**` совпадает с `/clients`,
     * `/clients/abc`, `/clients/a/b`, но не с `/clientsx`). Сверка — с `location.pathname`, с учётом регистра;
     * `*` и `**` внутри сегмента или `**` не в конце бросают ошибку при setup модуля (сборка и старт dev).
     *
     * Решение принимается один раз на ДОКУМЕНТ, по адресу, с которым он загружен: переход внутри SPA его не меняет —
     * документ, открытый на странице персонала, продолжает слать отчёты и после перехода на отключённый путь, а
     * документ, открытый на отключённом пути, не шлёт никогда. Default: [].
     */
    disabledRoutes?: string[]
  }
  /*
   * Path к модулю с default export-функцией:
   *   filter(error) → boolean — return false → событие НЕ шлётся в Sentry.
   *
   * Use case: project-specific skip-паттерны (штатные 503 на время обновления кластера и т. п.).
   * Если не задано — все non-4xx ошибки идут в Sentry (default-фильтрация 4xx работает всегда).
   * Ошибка приходит из хука `error` Nitro 3 как есть: h3 v2 `HTTPError` (поля `status`/`statusText`, а у неожиданных
   * ошибок — обёртка `unhandled: true` с исходной ошибкой в `cause`).
   *
   * Пример: errorReportFilter: '~~/server/utils/error-filter'
   */
  errorReportFilter?: string
  /*
   * Path к модулю с default export-функцией:
   *   enricher(error, event) → { extra?, tags? } — merge'ится поверх default
   *   buildSentryReport (url/method/headers/cause/appData).
   *   `event` — событие запроса Nitro 3 (h3 v2: `event.req` — Request, `event.url`, `event.context`), без `event.node`.
   *
   * Use case: project-specific дополнительный контекст для Sentry-issue.
   * Пример: errorReportEnricher: '~~/server/utils/error-enricher'
   */
  errorReportEnricher?: string
}

export interface ResolvedModuleOptions {
  dsn: string
  project: string
  org: string
  tunnelEndpoint: string
  replay: boolean
  replaysSessionSampleRate: number
  replaysOnErrorSampleRate: number
  additionalIgnorePatterns: (string | RegExp)[]
  excludeLocalhostInProd: boolean
  client: { disabledRoutes: string[] }
  errorReportFilter?: string
  errorReportEnricher?: string
}

/*
 * Что хранится в runtimeConfig.public.sentry: DSN, tunnelEndpoint, sample rate'ы replay и excludeLocalhost читает клиентский
 * плагин. Поскольку клиент всё равно видит DSN (в bundle), ничего нового не утекает.
 *
 * Но `additionalIgnorePatterns` содержит RegExp'ы — они не сериализуются в JSON
 * (улетают в `{}`). Поэтому regex-варианты живут только в runtime-памяти модуля
 * (передаются на client/server плагины через статическую генерацию кода в setup).
 */
export interface PublicRuntimeSentryConfig {
  dsn: string
  project: string
  org: string
  tunnelEndpoint: string
  replaysSessionSampleRate: number
  replaysOnErrorSampleRate: number
  excludeLocalhostInProd: boolean
  /*
   * Release name (commit SHA или semver) — теггирует events в Sentry,
   * привязывает sourcemaps и suspect-commits. Читается из `process.env.SENTRY_RELEASE`
   * на build-time. Если не задан — events идут без release, sourcemap upload пропускается.
   */
  release?: string
}
