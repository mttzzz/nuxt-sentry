export interface ModuleOptions {
    /** Sentry DSN. Required. */
    dsn: string;
    /** Sentry project slug — для sentryVitePlugin (sourcemap upload) и парсинга tunnel ingest URL. Required. */
    project: string;
    /** Sentry org slug. Default: 'pushka-biz'. */
    org?: string;
    /** Endpoint для tunnel-проксирования client → ingest. Default: '/api/sentry-tunnel'. */
    tunnelEndpoint?: string;
    /**
     * Session Replay (peer `@sentry/replay`). `false` — интеграция не подключается и `@sentry/replay`
     * не попадает в клиентскую сборку вовсе (ни чанка, ни prefetch); сэмплинг-опции ниже тогда не
     * действуют. Для тарифов Sentry с малой квотой replay. Default: true.
     */
    replay?: boolean;
    /** Default: 0.1 */
    replaysSessionSampleRate?: number;
    /** Default: 0.1 */
    replaysOnErrorSampleRate?: number;
    /**
     * Дополнительные паттерны к built-in (view-transition / stale-chunk / manifest-poll).
     * Передаются в `Sentry.init({ ignoreErrors })` как есть.
     */
    additionalIgnorePatterns?: (string | RegExp)[];
    /**
     * Если PROD-билд крутится на 127.0.0.1/localhost/0.0.0.0/::1 — не шлём события
     * в Sentry (страховка от прод-Sentry-noise из test-image'ов). Default: true.
     */
    excludeLocalhostInProd?: boolean;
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
        disabledRoutes?: string[];
    };
    errorReportFilter?: string;
    errorReportEnricher?: string;
}
export interface ResolvedModuleOptions {
    dsn: string;
    project: string;
    org: string;
    tunnelEndpoint: string;
    replay: boolean;
    replaysSessionSampleRate: number;
    replaysOnErrorSampleRate: number;
    additionalIgnorePatterns: (string | RegExp)[];
    excludeLocalhostInProd: boolean;
    client: {
        disabledRoutes: string[];
    };
    errorReportFilter?: string;
    errorReportEnricher?: string;
}
export interface PublicRuntimeSentryConfig {
    dsn: string;
    project: string;
    org: string;
    tunnelEndpoint: string;
    replaysSessionSampleRate: number;
    replaysOnErrorSampleRate: number;
    excludeLocalhostInProd: boolean;
    release?: string;
}
