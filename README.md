# @mttzzz/nuxt-sentry

Nuxt 4.7+ module для Nitro 3: shared Sentry boilerplate для проектов pushka.biz/modmb.com — только ошибки, без трассировки (server init, client init, nitro error capture, tunnel, логгер). Версия 2.x — без спанов, транзакций и Sentry Crons; с 1.0 модуль работает только на Nitro 3 (`nitro`), проекты на Nitro 2 (`nitropack`) остаются на 0.x.

## Что даёт

- **Server `Sentry.init`** вторым входом сборки Nitro 3 (`instrument.server.mjs`, первый импорт главного `index.mjs`; сборщики `rolldown`, `rollup`, `bun`) — Sentry стартует до application code. Раздел «Версия 1.0: только Nitro 3».
- **Без трассировки и Sentry Crons** (с 2.0.0) — ни спанов, ни транзакций, ни чек-инов на клиенте и сервере: `tracesSampleRate` и `tracesSampler` в `Sentry.init` не передаются, поэтому Bun-SDK сам не ставит свои performance-интеграции (PostgresJs, Redis и др.), а в клиентском бандле нет `browserTracingIntegration`, web-vitals и performance-кода `@sentry/browser-utils`. Раздел «Версия 2.0: без трассировки и Sentry Crons».
- **Nitro `error` hook → Sentry** — форвардит unhandled-ошибки из request-pipeline (`@sentry/bun` сам по себе ловит только process-level).
- **User context** — `Sentry.setUser` из `event.context.user` (better-auth / nuxt-authorization).
- **Логгер `createLogger`** (сервер и браузер, ≥ 0.17.0) — `warn`/`error` заводят issue сами: заголовок `[tag] сообщение: причина`, группировка — по стеку места вызова (причина и значения из сообщения в неё не входят), `Error` в аргументах — настоящий `captureException`. Строка в консоль прежняя, но идёт мимо `captureConsoleIntegration`: ровно одно событие на вызов. Раздел «Логгер: что уходит в Sentry».
- **Корреляция с OpenTelemetry** — интеграция `OtelEventTrace`: событие, пойманное внутри активного OTel-спана ядра (chassis), несёт его `trace_id` и `span_id` (на Sentry 11 без неё — trace браузера или trace запроса, который ведёт Sentry) — раздел «Корреляция trace_id событий ядра со спанами chassis».
- **Client `Sentry.init`** — Vue, console-logging, ignore-errors (view-transition / stale-chunk / manifest-poll noise), `beforeSend` интеграция со `@mttzzz/nuxt-stale-deploy-guard/sentry`. `beforeSend` дропает события, у которых весь стек не наш: анонимные кадры, `*-extension://`, движковые `[native code]`, кадры на URL документа и кадры с источником `undefined` — так WebKit (Chrome iOS) атрибутирует ошибки инжектированных браузером скриптов перевода/автозаполнения; код приложения живёт только в бандлах. URL документа — текущий или любой прежний (с 2.1.1): переход SPA меняет адрес документа, а кадры инжекта остаются на адресе, где скрипт исполнился, поэтому плагин запоминает адрес на старте и после каждого перехода роутера. Исключение без кадров дропается только по точной сигнатуре такого инжекта (`Error: La`). Session Replay подключается после init динамическим импортом `@sentry/replay` — отдельный чанк с origin приложения, entry легче на ~35 КБ gz; на localhost/dev (Sentry выключен) чанк не грузится. `replay: false` убирает `@sentry/replay` из сборки целиком (тарифы с малой квотой replay).
- **Tunnel** `/api/sentry-tunnel` (с test-mode gate против полива прод-Sentry событиями из test-image'ов).
- **Отчёт о проглоченных сбоях чанков** — событие `app:chunk-reload-blocked` от `@mttzzz/nuxt-stale-deploy-guard` («сбой чанка проглочен, перезагрузки не будет») становится Sentry-событием: по одной issue на причину, мимо `ignoreErrors` и `staleChunkFilter`. Исключение — `not-stale` (чанк не грузится при актуальном билде, вкладка жива): с 0.18.0 это breadcrumb, а не issue. Раздел «Сбои загрузки чанков».
- **Ранний inline-beacon** — для исходов, при которых клиентского SDK нет или он ещё не поднят: браузер без import maps (iOS < 16.4, приложение не стартует), `retry-failed` — страница не загрузилась и после автоматической перезагрузки (guard ≥ 0.6.0) и `app:load-timeout` — watchdog'а «приложение не загрузилось за N с» (guard ≥ 0.7.0; стадия и диагностика причины — guard ≥ 0.8.0). ES5-скрипт в `<head>` сам шлёт событие через tunnel. Только в production-сборке.
- **Страницы без клиентского Sentry** — `sentry.client.disabledRoutes`: документ, открытый на указанном пути (публичные страницы, окружение которых не починить), не поднимает ни SDK, ни хуки, ни ранний beacon. Серверный Sentry не затрагивается. Раздел «Страницы без клиентского Sentry».
- **Source-map upload** — `@sentry/vite-plugin` под `SENTRY_AUTH_TOKEN` в production; после загрузки клиентские карты удаляются из `.output/public`, телеметрия CLI плагина выключена — раздел «Загрузка карт: что делает сборка». С `SENTRY_DEFERRED_UPLOAD_FILE` (≥ 1.1.0; в линии 0.x — с 0.19.0) загрузку ведёт отдельный процесс (bin `nuxt-sentry-upload`), и сборка в Sentry не ходит вовсе.

## Установка

```sh
bun add github:mttzzz/nuxt-sentry#main
# peer deps уже стоят в проектах: @sentry/bun, @sentry/vue, @sentry/replay, @sentry/core (все ^11.10.0), @sentry/vite-plugin (^11.15.0, с 1.1.0; в линии 0.x — с 0.19.0), @opentelemetry/api (^1.9.0, с 0.15.2)
# @sentry/* держать ОДНОЙ версии (вторая копия @sentry/core при дрейфе ломает replay и клиент молча); @sentry/replay — в той же версии, что @sentry/vue
```

## Версия 1.0: только Nitro 3

Начиная с 1.0 (в том числе в 2.x) модуль написан под Nitro 3 (`nitro`, h3 v2) и Nuxt ≥ 4.7; веток под Nitro 2 (`nitropack`, h3 v1) в нём нет. Проекты на Nitro 2 остаются на 0.x (`github:mttzzz/nuxt-sentry#v0.18.1`).

- **Требования.** Nuxt ≥ 4.7 и `nitro` в `dependencies` проекта: по `package.json` Nuxt выбирает Nitro 3 (peer `nitro >=3.0.0-0`). На Nitro 2 модуль бросает на setup («модуль ≥ 1.0 работает только на Nitro 3»): `meta.compatibility` при несовпадении лишь отключает модуль с предупреждением, и сервер остался бы без Sentry молча.
- **Как серверный `Sentry.init` попадает в сборку.** Модуль добавляет в сборку Nitro второй вход `instrument.server.mjs` (хук `build:config`) и дописывает `import './instrument.server.mjs'` первой строкой главного `index.mjs` (плагин в `buildPlugins`, он общий для всех сборщиков). Init исполняется раньше кода приложения у `rolldown` (по умолчанию), `rollup` и `bun`. Однофайловая сборка (`inlineDynamicImports`) и сборщики без второго входа (`rspack`, `vite` — в смоуке не проверялись) получают init модулем в `polyfills` Nitro: его каждый entry импортирует первым. Если init не выполнился, плагин `capture-errors` бросает на старте с понятным текстом, а не теряет серверные события молча.
- **Серверный код.** Обработчик tunnel — на `nuxt/server`; плагины — Nitro 3 (`nitro3`); событие запроса — веб-стандартный `Request` (`event.req`), а не `event.node.req`. `defineSentryTask` берёт `defineTask` из `nitro/task`.
- **Фильтр и enricher ошибок** (`errorReportFilter`, `errorReportEnricher`) получают ошибку Nitro 3 как есть: `HTTPError` h3 v2 с полями `status` / `statusText` (вместо `statusCode` / `statusMessage` h3 v1). Необработанную ошибку h3 оборачивает в `HTTPError` с `unhandled: true`, в Sentry уходит исходная ошибка из `cause`. Второй аргумент enricher — событие запроса Nitro 3 (`event.req`, `event.url`, `event.context`), без `event.node`. `extra.url` — путь без query.
- **Серверные карты** чистятся в каталоге вывода сервера (`nitro.options.output.serverDir`) после сборки Nitro, а не в `.output`.
- **Консольное эхо ошибки h3.** h3 v2 сам печатает необработанную ошибку обработчика в консоль (`console.error(HTTPError)`, `unhandled: true`), и `captureConsoleIntegration` заводил из этой строки второе событие рядом с событием хука `error` (две issue на одну 5xx; Dedupe их не склеивает: цепочки `[Error, HTTPError]` и `[Error]` разные). Серверный `beforeSend` отбрасывает консольное событие, если в `hint.originalException` лежит такая ошибка; остальные `console.error` дают события как раньше, строка в логе пода остаётся (`silent` у h3 не включаем).
- **Проверка.** `test/e2e/nitro-v3-server.test.ts` собирает playground на Nuxt 4.7 + `nitro@3.0.261103-rc` сборщиками `rolldown` и `bun`, поднимает собранный сервер и принимает конверты локальным приёмником вместо Sentry: порядок init, ошибка обработчика, 4xx, `logger.error`, tunnel.

## Версия 2.0: без трассировки и Sentry Crons

2.0 оставляет модулю то, ради чего он нужен, — ошибки (хук `error` Nitro, console-issue, логгер, tunnel, отчёты о сбоях загрузки, replay, карты), и убирает всё, что рисует спаны и чек-ины: трассировку на клиенте и сервере и Sentry Crons. Причины (замер 01.12.2026): организация на бесплатном тарифе Sentry, issue разбираются по событиям, а к трейсам за 60 дней обращались трижды — все три раза «Total Spans: 0»; за ноябрь принято 3,38 млн спанов, и ещё 7,2 млн клиент выбросил сам; у ai.pushka.biz и pushka-vpn-admin уже стоял `tracesSampleRate: 0`, а `browserTracingIntegration` всё равно ехала в бандле (kp.modmb.com: ≈ 80 КБ raw в entry); из 30 мониторов Crons 29 выключены тарифом, единственный активный заглушён, 127 тыс. чек-инов в месяц отвергались.

**Что убрано (ломающие изменения):**

- **Опции модуля** `tracesSampleRate`, `queueTracesSampleRate`, `tracePropagationTargets`, а вместе с ними `ignoredRoutes` (она работала только на серверный `tracesSampler`) и `cachePrefix` (обязательная, работала только на `Sentry.redisIntegration`, которая рисует спаны). Из `ModuleOptions`, из `runtimeConfig.public.sentry` и из виртуального модуля `#nuxt-sentry/config` соответствующие поля и экспорты удалены.
- **Клиент:** нет `browserTracingIntegration`, `tracesSampleRate`, `tracePropagationTargets` и `ignoreSpans` (экспорт `CLIENT_IGNORE_SPANS` тоже). В бандле нет `browserTracingIntegration`, web-vitals и performance-кода `@sentry/browser-utils` (проверяет `test/e2e/client-no-tracing-bundle.test.ts`). Исключение — `replay: true`: performance-код browser-utils использует сам `@sentry/replay`, и он лежит в ленивом чанке replay; entry от него свободен. Браузер больше не метит свои запросы заголовками `sentry-trace` и `baggage`.
- **Сервер:** нет `tracesSampler` (`traces-sampler.ts`) и `Sentry.redisIntegration`. Без `tracesSampleRate` и `tracesSampler` Bun-SDK сам не добавляет свои performance-интеграции: на серверной фикстуре замера 24 интеграции вместо 56 (раздел «PostgresJs и другие интеграции, рисующие спаны»).
- **`instrumentPostgresJs`:** auto-import и subpath `@mttzzz/nuxt-sentry/utils` удалены, клиент `postgres(...)` используется как есть.
- **Sentry Crons:** `withCronMonitor` (auto-import и subpath `@mttzzz/nuxt-sentry/cron`) и поле `cron` у `meta` в `defineSentryTask` удалены.
- **`defineSentryTask`:** без `startNewTrace`, `startSpan(op: 'task')` и `withMonitor`. Остались логгер `task:<name>` и перехват ошибки (`logger.error` → issue, возвращается `{ result: 'error', message }`). `runSentryTaskBody` больше не принимает аргумент `sentry`.
- **Bull (`@mttzzz/nuxt-sentry/queue`):** `instrumentQueueProducer` удалён — без спанов `queue.publish` и trace-заголовков в данных задачи он ничего не делает. `withSentryConsumer(queueName, job, fn)` остался без спанов и `continueTrace`: упавшая задача по-прежнему уходит в Sentry (`captureException`) и пробрасывается дальше, а событие несёт тег `queue.name` и контекст `job` (`id`, `name`, `attemptsMade`).

**Что не изменилось:**

- Всё про ошибки: хук `error` Nitro, `errorReportFilter` и `errorReportEnricher`, `captureConsoleIntegration`, `beforeSend`, ignore-паттерны, логгер, tunnel, отчёты `app:chunk-reload-blocked` и `app:load-timeout`, ранний beacon, `client.disabledRoutes`, replay, `enhanceFetchErrorMessages`, release, загрузка карт и `SENTRY_DEFERRED_UPLOAD_FILE`.
- `OtelEventTrace` — корреляция событий со спанами OpenTelemetry ядра (chassis) работает и при выключенных спанах Sentry.
- `tracePropagationTargets: []` в серверном `Sentry.init`: это не трассировка, а запрет. Без спанов Sentry всё равно продолжает trace и по умолчанию метит исходящие запросы заголовками `sentry-trace` и `baggage`; пустой список не даёт адресам пользователей, шлюзу моделей, платёжкам и S3 их получать (проверяет `test/unit/server-sentry-traffic.test.ts`).
- Peer-зависимости и их версии: версии `@sentry/*` менять не нужно.

**Что меняется в событиях.** `contexts.trace.trace_id` события внутри OTel-спана ядра — как раньше (id спана OTel). Вне спана это trace запроса, который Sentry ведёт без спанов: браузер `sentry-trace` больше не шлёт, поэтому у серверного события новый `trace_id` на запрос, а не trace браузера; `span_id` такого события случайный, http.server-спана нет. Упавшую задачу Bull раньше показывал спан `queue.process` в trace события, теперь — тег `queue.name` и контекст `job` на самом событии. Транзакции, спаны и чек-ины Crons в проект не уходят вовсе.

**Миграция с 1.x** (потребитель, `github:mttzzz/nuxt-sentry#v2.0.0`):

1. `nuxt.config.ts`: убрать из `sentry: { … }` опции `tracesSampleRate`, `queueTracesSampleRate`, `tracePropagationTargets`, `ignoredRoutes` и `cachePrefix`; остальные опции остаются как были.
2. `instrumentPostgresJs`: писать `postgres(url, opts)` вместо `instrumentPostgresJs(postgres(url, opts))` и убрать импорт из `@mttzzz/nuxt-sentry/utils` (подпути больше нет).
3. `defineSentryTask`: убрать `cron` из `meta` (в типе поля больше нет); в тестах, которые зовут `runSentryTaskBody`, убрать аргумент `sentry`. Мониторы Crons по задачам больше не создаются: что задача не запустилась, ловит планировщик проекта.
4. `withCronMonitor(slug, schedule, fn)` (auto-import или `@mttzzz/nuxt-sentry/cron`) заменить вызовом `fn()`.
5. Bull: `instrumentQueueProducer(queue)` заменить на `queue`; вызовы `withSentryConsumer(queueName, job, fn)` оставить как есть. Поля `_sentryTrace`, `_sentryBaggage` и `_sentryPublishedAt` в задачах, поставленных версией 1.x, безвредны: обработчик их не читает.
6. Прикладной код, который зовёт SDK напрямую: `Sentry.withMonitor(...)` убрать, оставив тело (чек-ины Crons не зависят от спанов, и тариф их отвергает); `Sentry.startSpan`, `startInactiveSpan`, `startNewTrace` и `continueTrace` убрать (при выключенных спанах они только вызывают колбэк).
7. Проверка: `rg -n "tracesSampleRate|queueTracesSampleRate|tracePropagationTargets|ignoredRoutes|cachePrefix|instrumentPostgresJs|instrumentQueueProducer|withCronMonitor|withMonitor|startSpan|startNewTrace|continueTrace|nuxt-sentry/(utils|cron)" nuxt.config.ts server app` ничего не находит, `nuxt prepare` и typecheck зелёные.
8. В окружении сервера не должно быть `SENTRY_TRACES_SAMPLE_RATE`: `@sentry/node` читает её, пока опция `tracesSampleRate` не задана, и спаны (вместе с performance-интеграциями) включились бы снова.

## Конфиг

```ts
// nuxt.config.ts
export default defineNuxtConfig({
  modules: ['@mttzzz/nuxt-stale-deploy-guard', '@mttzzz/nuxt-sentry'],
  sentry: {
    dsn: 'https://<key>@<host>/<projectId>', // required
    project: 'easy2-pushka-biz', // required: Sentry project slug
    // org: 'pushka-biz',                     // default
    // tunnelEndpoint: '/api/sentry-tunnel',  // default
    // replay: true,                          // false → @sentry/replay не попадает в сборку вовсе
    // replaysSessionSampleRate: 0.1,
    // replaysOnErrorSampleRate: 1,
    // additionalIgnorePatterns: [],
    // excludeLocalhostInProd: true,
    // client: { disabledRoutes: ['/clients/**'] }, // документ на таком пути не шлёт клиентских событий — раздел «Страницы без клиентского Sentry»
  },
})
```

## Env vars

- `NODE_ENV=production` — Sentry активен только здесь.
- `SENTRY_DISABLED=1` — явный off-switch (для test-image'а с `target=production`).
- `NUXT_TEST_MODE=1` (через `runtimeConfig.testMode`) — tunnel отвечает 204, не форвардит.
- `SENTRY_AUTH_TOKEN` — build-time, для sourcemap upload через `@sentry/vite-plugin`; с ним же плагин убирает карты из сборки после загрузки (`sourcemaps.deleteSourcemapsAfterUpload`, ≥ 0.16.0), а модуль выключает телеметрию CLI (`SENTRY_CLI_NO_TELEMETRY=1`, если не задана явно).
- `SENTRY_DEFERRED_UPLOAD_FILE` — build-time, ≥ 1.1.0 (в линии 0.x — с 0.19.0): абсолютный путь манифеста; включает загрузку карт отдельным процессом вместо загрузки внутри сборки. Действует только вместе с `SENTRY_AUTH_TOKEN` под `NODE_ENV=production`; без неё сборка ведёт себя как раньше. Раздел «Загрузка карт: что делает сборка».

## Sentry 11 (модуль ≥ 0.15.0)

Минимальные версии peer: `@sentry/bun`, `@sentry/vue`, `@sentry/replay`, `@sentry/core` — **^11.10.0**, `@sentry/vite-plugin` — **^11.15.0** (с 1.1.0, в линии 0.x — с 0.19.0: режим отдельной загрузки опирается на опцию плагина `sourcemaps.upload: false`, она есть с 11.15.0; до этого хватало ^11.12.0 — с 0.16.0 `sourcemaps.deleteSourcemapsAfterUpload` с Vite-интеграцией есть с 11.12.0; Node ≥ 20.19, Bun ≥ 1.3.14), `@opentelemetry/api` — **^1.9.0** (с 0.15.2). Модуль проверяется на **11.14.0** (dev-зависимости), `@sentry/vite-plugin` — на **11.15.0**. Версии 10.x и `@sentry/vite-plugin` 5.x больше не поддерживаются: проекты на `#main` заденет только бамп их лока.

Мониторинг на 11 остаётся таким, каким был на 10.x: что Sentry 11 включает сам — выключено или возвращено (`runtime/utils/server-init-options.ts`, `client-init-options.ts`, `data-collection.ts`; итоговую конфигурацию и трафик проверяют тесты `server-sentry-traffic`, `client-init-options`).

| Опция / поведение                                   | На 10.x                                                                                                | Умолчание 11                                                                                                                                                                                     | Здесь                                                                                                                                                          |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sendDefaultPii: true`                              | user/IP, cookie, заголовки, query — собирались                                                         | опция удалена, заменена `dataCollection`                                                                                                                                                         | удалена; политика записана целиком в `DATA_COLLECTION`                                                                                                         |
| `enableLogs: false`                                 | логи Sentry выключены                                                                                  | опция удалена, логи — по факту использования `Sentry.logger`/`consoleLoggingIntegration`                                                                                                         | удалена, в коде их нет                                                                                                                                         |
| тела HTTP-запросов                                  | Bun-SDK не читал                                                                                       | `bunServerIntegration` читает тела POST (`medium`, ≤10 КБ): пароли, платежи                                                                                                                      | `dataCollection.httpBodies: []` + `maxRequestBodySize: 'none'` у `bunServerIntegration`/`bunHttpServerIntegration`                                             |
| cookie сессии и `authorization`                     | в событие уходили СЫРЫМИ (и в `extra.headers` nitro-события)                                           | значения по чувствительным именам → `[Filtered]` (cookie `better-auth.session_token`, `__Secure-…`, заголовок `cookie` целиком, `authorization`, `token=`/`key=` в query)                        | `[Filtered]` в `request.*` (умолчание 11) и в `extra.headers` (`redact-headers.ts`)                                                                            |
| request-сессии (Release Health, агрегат раз в 60 с) | нет, только процессная сессия                                                                          | `sessions: true` у `bunServerIntegration`/`bunHttpServerIntegration`                                                                                                                             | `sessions: false`; процессная сессия как была                                                                                                                  |
| `sentry-trace`/`baggage` в исходящих                | в `fetch` на Bun — нет; в `node:http(s)` — были                                                        | `fetchIntegration` добавляет во все исходящие `fetch`                                                                                                                                            | `tracePropagationTargets: []` (ни `fetch`, ни `node:http(s)`) и без `fetchIntegration`; спанов нет, но без них Sentry метит исходящие по умолчанию             |
| `dedupeIntegration` на сервере                      | нет (в браузере была)                                                                                  | есть: режет подряд идущие одинаковые события глобально                                                                                                                                           | убрана с сервера                                                                                                                                               |
| `attachStacktrace`                                  | `true` (задано модулем)                                                                                | `true`                                                                                                                                                                                           | `true`                                                                                                                                                         |
| `frameContextLines`                                 | 7                                                                                                      | 5                                                                                                                                                                                                | 7                                                                                                                                                              |
| `queues`, `mcp` (категории `dataCollection`)        | не было, не собирались                                                                                 | `true`                                                                                                                                                                                           | `false`                                                                                                                                                        |
| runtime-инжект диагностических каналов              | нет                                                                                                    | `enableRuntimeChannelInjection: true` (на Bun 1.4.4 неактивен: нет `Module.registerHooks`)                                                                                                       | `false`                                                                                                                                                        |
| сессии браузера                                     | `lifecycle: 'route'` (сессия на навигацию SPA)                                                         | `'page'`; статус `unhandled` вместо `crashed`                                                                                                                                                    | `browserSessionIntegration({ lifecycle: 'route' })`; `unhandled` не настраивается — цифры crash-free сдвинутся                                                 |
| `systemErrorIntegration` (`NodeSystemError`)        | в Bun-SDK не было                                                                                      | ставится по умолчанию; на Bun ≥ 1.4.3 активна: вырезает `'path'`/`'dest'` из `exception.value` (ENOENT/EACCES теряют путь в заголовке), добавляет `contexts.node_system_error`                   | снята с сервера (≥ 0.15.1): заголовки и группировка как на 10.x                                                                                                |
| `trace_id` события внутри OTel-спана (chassis ядра) | trace_id и span_id активного OTel-спана (`setupEventContextTrace` из `@sentry/opentelemetry`)          | `contexts.trace` из активного спана Sentry перекрывает прочее: событие в OTel-спане несёт trace_id браузера (`sentry-trace`) или http.server-спана; `openTelemetryIntegration()` не помогает     | интеграция `OtelEventTrace` (≥ 0.15.2, `preprocessEvent`): в спане — trace_id/span_id OTel, вне — как у Sentry; peer `@opentelemetry/api`                      |
| текст нативной сетевой ошибки `fetch` (браузер)     | суффикс ` (host)` дописывался только к абсолютным URL (на относительном `new URL(url)` без базы падал) | `enhanceFetchErrorMessages: 'always'` дописывает хост в `error.message` и для относительных URL: «Load failed (ai.pushka.biz)» ломает проверки приложения и AI SDK (`message === 'load failed'`) | `'report-only'` (≥ 0.15.1): текст ошибки приложения нативный, хост — только в значении исключения события Sentry (у относительных URL он там теперь тоже есть) |
| интеграция `PostgresJs` (с 11.11)                   | на Bun её не было                                                                                      | по умолчанию, пока включены спаны: подписка на канал `postgres:query` postgres ≥ 4, на каждый запрос разбор текста SQL ещё до решения «будет ли спан»                                            | не ставится (2.0.0): спанов нет, и Bun-SDK без них её не добавляет; в 0.16–1.x снималась при нулевых rate — замер ниже                                         |

Что оставлено как умолчание 11 (побочных эффектов на мониторинг нет): `conversationIdIntegration`, error-интеграции фреймворков, `Nitro` (на Nitro 3 проверено смоуком 1.0: в ответах нет `Server-Timing`, `sentry-trace` и `baggage`). Трассировки нет (2.0.0): ни `tracesSampleRate`, ни `tracesSampler` не передаются, спаны выключены — раздел «Версия 2.0: без трассировки и Sentry Crons».

### Загрузка карт: что делает сборка (модуль ≥ 0.15.1)

Под `NODE_ENV=production` и `SENTRY_AUTH_TOKEN` плагин `@sentry/vite-plugin` 11 исполняет npm-CLI `sentry` внутри процесса сборки (release → set-commits → finalize → deploy → артефакт-бандл с debug-id).

- **Телеметрия CLI выключена.** CLI шлёт СВОЮ телеметрию (транзакция `cli.command` на каждую команду, теги `sentry.org`/`sentry.project`) на `o1.ingest.us.sentry.io`; `telemetry: false` плагина гасит только телеметрию самого плагина. Модуль ставит `SENTRY_CLI_NO_TELEMETRY ??= '1'` до запуска плагина: явное значение (в том числе `0`) не перетирается.
- **Клиентские карты не попадают в сборку (≥ 0.16.0).** Модуль включает опцию плагина `sourcemaps.deleteSourcemapsAfterUpload` (peer `@sentry/vite-plugin` ≥ 11.12.0): плагин кладёт карту на загрузку и убирает её из бандла до записи в выходной каталог Vite, поэтому ни в `.output/public`, ни в образ, ни на CDN она не попадает (у ai.pushka.biz это 630 файлов, 46 МБ, с `sourcesContent`). Карту `visible` (`sourcemap.client: true`) плагин переключает в `hidden`. До 0.16.0 карты удалял хук `nitro:build:public-assets`: глоб самого плагина (`.output/**/*.map`) срабатывал в `writeBundle`, когда `.output/public` ещё не существовало (Nitro копирует `<buildDir>/dist/client` позже), и не находил ничего. Серверные карты (`.output/server`, бандл Nitro, плагин Sentry там не работает) по-прежнему чистит хук `compiled`. Без токена карты не выгружались, и их никто не трогает. Гард — `test/e2e/sourcemap-build.test.ts`: настоящая сборка против поддельного Sentry, в `.output` ни одного `*.map*`, а артефакт-бандл ушёл на загрузку.
- **Если карты нужны вне Sentry**, в рамках сборки с токеном их не получить — они не пишутся вовсе: соберите без `SENTRY_AUTH_TOKEN`, карты останутся в `<buildDir>/dist/client`.
- **Отдельная загрузка (`SENTRY_DEFERRED_UPLOAD_FILE`, ≥ 1.1.0; в линии 0.x — с 0.19.0).** Обычно карты грузятся внутри `writeBundle` клиентской сборки, и сборка ждёт Sentry: 6–10 с, а у ~4 % сборок ещё +29 с — npm-CLI `sentry`, который плагин исполняет в своём процессе, держит таймаут 30 с на запрос и повторяет зависший. Переменная переносит загрузку в отдельный процесс, он идёт параллельно со сборкой Nitro, пушем образа и публикацией на CDN. Режим включается только там, где модуль и так подключает плагин (`NODE_ENV=production` и `SENTRY_AUTH_TOKEN`); без переменной всё как описано выше. Что при этом происходит:
  - **Сборка в Sentry не ходит.** Плагин остаётся ради debug-id и релиза в чанках: `sourcemaps: { upload: false, deleteSourcemapsAfterUpload: false }` и `release: { create/finalize/setCommits/deploy: false }`. Выданные чанки получают `//# debugId=` (в обычном режиме штамп ставился только на временные копии для загрузки, а в образ уходили чанки без комментария). В карту плагин пишет `debug_id`, когда она лежит в бандле строкой; у Rolldown (Vite 8, его берёт Nuxt 4.7) часть карт остаётся без штампа, и это не важно: загрузчик берёт id из чанка и дописывает его карте при загрузке. `release.inject` не тронут. Тест `test/e2e/sourcemap-deferred-build.test.ts` перехватывает исходящие запросы процесса сборки и требует ноль.
  - **Карты остаются на диске ровно столько, сколько нужно загрузчику.** Клиентские карты `visible` (`sourcemap.client: true`, и `vite.build.sourcemap: true`) модуль переводит в `hidden`; `sourcemap.client: false` не трогает — загрузчик ничего не найдёт и закончит кодом 1. Карты лежат в `<buildDir>/dist/client` (в образ каталог не упаковывается). Nitro 3 копирует их в `.output/public` — модуль убирает их оттуда сразу после копирования, на хуке `nitro:build:public-assets`: Nuxt зовёт его внутри `build:config` сборки Nitro, до того как сборщик составит список публичных файлов сервера (`#nitro/virtual/public-assets-data`). Позже нельзя: список повёз бы в серверном бандле мёртвые записи о картах (запрос такой карты отвечает 404, но список врёт и распухает). Ещё раз карты убираются на `compiled`; серверные карты по-прежнему чистит `compiled`. Порядок хуков проверен на `nitro@3.0.261103-rc` со сборщиками `rolldown` (по умолчанию) и `bun`; на `rollup` он тот же, но фикстура на нём не собирается (`RollupError` в `@vue/shared`, к модулю не относится).
  - **Загрузчик.** Когда клиентская сборка записана (плагин Vite с `applyToEnvironment` только для окружения `client`, `writeBundle` с `order: 'post'`, раз за сборку), модуль пишет манифест и запускает `/bin/sh -c '"$0" "$1" "$2"; echo $? > "$2.exit"' <рантайм сборки> dist/runtime/sourcemap-upload-cli.js <манифест>` отдельным процессом (`detached`, stdout и stderr — в журнал, а не наследуются: шаг CI ждал бы закрытия трубы). Рантайм — тот, на котором идёт сборка: Bun или Node ≥ 22; загрузчик — обычный JS из `dist/`, без TS. Делает то же, что плагин в `writeBundle`: `createRelease()` (release → set-commits → finalize → deploy), затем `uploadSourcemaps()` по всем `*.js`/`*.mjs`/`*.cjs` и картам каталога клиента — менеджером `@sentry/bundler-plugins`, который берётся от `@sentry/vite-plugin` (та же копия, что у сборки; новой зависимости нет).
  - **Файлы контракта** лежат рядом с манифестом `<файл>` (путь из `SENTRY_DEFERRED_UPLOAD_FILE`):

    | Файл          | Содержимое                                                                                                                                                                                                                             |
    | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
    | `<файл>`      | манифест: `version: 1`, `org`, `project`, `release` (имя, `setCommits`, `deploy` — как в обычном режиме; нет без `SENTRY_RELEASE`), `url` (`SENTRY_URL`, если задан), `dirs` (абсолютные каталоги клиентской сборки). Токена в нём нет |
    | `<файл>.log`  | stdout и stderr загрузчика (дозапись)                                                                                                                                                                                                  |
    | `<файл>.pid`  | PID оболочки-обёртки                                                                                                                                                                                                                   |
    | `<файл>.exit` | код выхода загрузчика: `0` — карты загружены; `1` — ошибка загрузки или нечего загружать; `2` — неверный вызов (нет манифеста или `SENTRY_AUTH_TOKEN`)                                                                                 |

    Токен загрузчик берёт только из окружения. Если запустить его не удалось (нет `/bin/sh` и т.п.), модуль пишет причину в `.log`, `1` в `.exit` и предупреждает — сборку это не роняет. Прошлые `.exit` и `.pid` с тем же путём модуль удаляет при старте, чтобы ждущий не принял чужой код.

  - **Кто ждёт.** Шаблон деплоя ждёт `.exit`, пока жив процесс из `.pid`, в конце сборочной задачи — до выкатки релиза (helm), печатает `.log` и превращает ненулевой код или таймаут в `::warning::`. Сбой загрузки не роняет ни сборку, ни выкатку, как и раньше.
  - **Ручной перезапуск:** `SENTRY_AUTH_TOKEN=… nuxt-sentry-upload <манифест>` (bin пакета; адрес Sentry и релиз берутся из манифеста). Те же коды выхода.
  - **Чем отличается от обычного режима.** (1) Ошибки видны: плагин в обычном режиме работает с `silent: true` и без обработчика, поэтому упавший `set-commits` (в Sentry нет интеграции репозитория, клон сборки неглубокий) молча обрывал finalize и deploy; загрузчик пишет ошибки в журнал и заканчивает кодом 1, но release, карты и deploy всё равно пытается довести. Исключение — сам `set-commits`: загрузчик включает ему `setCommits.shouldNotThrowOnFailure`, и его сбой не меняет код выхода, не обрывает finalize и deploy, а в журнал уходит одна строка `set-commits не прошёл…` (плагин пишет такой сбой уровнем debug, загрузчик берёт его у логгера менеджера). Коммиты релизу проставляет шаг finalize деплоя, где есть полная история git. (2) Загружается только каталог клиента: плагин в обычном режиме срабатывает и на серверное окружение Vite (`ssr`; у SPA это один модуль), здесь второй загрузки нет. (3) Нужен `@sentry/vite-plugin` ≥ 11.15.0: на более старом `upload: false` игнорируется, и сборка грузила бы карты сама. Если `.output` не должен содержать карт, а `sourcemap.client: false`, режим ничего не загрузит — как и обычный.

### PostgresJs и другие интеграции, рисующие спаны

С 11.11 `PostgresJs` — интеграция Sentry по умолчанию, пока включены спаны (`tracesSampleRate` или `tracesSampler` в опциях): на Bun она подписывается на канал `postgres:query`, который публикует postgres ≥ 4, и на каждый запрос, ещё до решения «будет ли спан», разбирает текст SQL (санитайзер, имя спана, атрибуты). Замер 19.11.2026: Bun 1.4.5, Sentry 11.14.0 с опциями модуля 1.x и `tracesSampleRate: 0`, postgres 4.1.1, общий Postgres дорожек 18.7, 10 соединений, `unsafe` с параметрами (как у drizzle), прогоны чередовались по кругу, аллокации — сумма «bytes allocated this cycle» из `BUN_JSC_logGC=1`:

| запрос на 10 параллельных соединений | без Sentry            | Sentry без PostgresJs | Sentry с PostgresJs | PostgresJs добавляет              |
| ------------------------------------ | --------------------- | --------------------- | ------------------- | --------------------------------- |
| 19 байт SQL                          | 18,6 мкс CPU, 4,4 КБ  | 18,0 мкс, 4,5 КБ      | 27,6 мкс, 9,9 КБ    | +9,6 мкс (+53 %), +5,4 КБ (×2,2)  |
| 2 КБ SQL                             | 36,5 мкс CPU, 11,9 КБ | 33,7 мкс, 11,7 КБ     | 96,5 мкс, 57,6 КБ   | +62,8 мкс (×2,9), +45,9 КБ (×4,9) |

Внутри http.server-спана с несэмплированным корнем добавка не меньше (2 КБ SQL: +68 мкс CPU, +47 КБ), пропускная способность на 2 КБ SQL падает с ≈34 до ≈12 тыс. запросов/с. Повторный прогон (5 раундов по 100 тыс. запросов, шумный хост) даёт тот же порядок: +56 мкс на запрос с 2 КБ SQL.

**Решение.** С 2.0.0 спанов нет вовсе: `tracesSampleRate` и `tracesSampler` в `Sentry.init` не передаются, и Bun-SDK не добавляет ни `PostgresJs`, ни остальные свои performance-интеграции (`getTracingIntegrations()`: `Redis`, `Postgres`, `Prisma`, `Mongo`, `Mysql`, клиенты LLM и др.). На канале `postgres:query` нет подписчиков, postgres не строит контекст запроса, цена нулевая; обёртка `instrumentPostgresJs` не нужна и удалена. В 0.16–1.x то же достигалось только для `PostgresJs` (модуль снимал её при `tracesSampleRate: 0` и `queueTracesSampleRate: 0`), остальные интеграции ставились: на серверной фикстуре замера 01.12.2026 — 56 интеграций у 1.1.0 против 24 у 2.0.0 (32 убраны). Что их нет, проверяют `test/unit/server-postgres-js.test.ts` и `test/unit/server-sentry-traffic.test.ts` на настоящем SDK под Bun.

### Предупреждение Sentry про инъекцию каналов на Bun (Sentry ≥ 11.12)

На Bun при старте Sentry печатает одну строку `[Sentry] No diagnostics-channel injection detected…`: каналы-интеграции инжектятся только сборкой с плагином `@sentry/bun/plugin`, а Bun 1.4 не умеет инжект во время работы (нет `Module.registerHooks`, oven-sh/bun#27369), поэтому модуль его выключает (`enableRuntimeChannelInjection: false`). Решение: принять, не гасить. Строка идёт мимо `captureConsoleIntegration` и issue в Sentry не создаёт (проверяет `test/unit/server-postgres-js.test.ts`).

### Корреляция trace_id событий ядра со спанами chassis (модуль ≥ 0.15.2)

Ядро ведёт свои OpenTelemetry-спаны (chassis: запрос, задание pg-boss), и событие Sentry, пойманное внутри такого спана, должно нести его `trace_id` и `span_id` — по ним issue находится в хранилище трейсов. На 10.x так и было (`setupEventContextTrace` из `@sentry/opentelemetry`); на 11 `contexts.trace` берётся из активного спана самого Sentry и перекрывает всё остальное, поэтому событие в спане chassis несло trace браузера (входящий `sentry-trace`) или http.server-спана, а `Sentry.openTelemetryIntegration()` ничего не меняет. Интеграция `OtelEventTrace` (`runtime/utils/otel-event-trace.ts`, входит в `buildServerIntegrations`) на `preprocessEvent` — до того, как scope положит свой спан — ставит событию `trace_id` и `span_id` активного OTel-спана. Вне спана, при невалидном контексте и у транзакций событие не трогается: `trace_id` остаётся как у Sentry — у запроса с `sentry-trace` браузера, иначе новый на запрос (с 2.0.0 Sentry модуля не создаёт http.server-спан, `span_id` такого события случайный). `@opentelemetry/api` — peer (`^1.9.0`), и копия должна быть одна, та же, что у ядра: из реестра API читает только та копия, чей minor не новее minor копии, которая ставит менеджер контекста, — иначе событие молча остаётся на trace Sentry. Сценарии «в спане / вне спана × с `sentry-trace` / без» — `test/unit/server-otel-event-trace.test.ts` (настоящие Sentry, `Bun.serve` и OpenTelemetry в отдельном процессе).

## Server-side utilities (auto-imported)

После регистрации модуля в server-runtime'е consumer'а доступны следующие auto-imports — без явного `import`:

### `createLogger(tag) → Logger`

```ts
const log = createLogger('amo-sync')
log.debug('low-level diag', { count }) // off в production
log.info('synced ok', { count }) // console + Sentry breadcrumb (info), не issue
log.warn('rate limit hit', { retry: 3 }) // → issue (level=warning): captureMessage '[amo-sync] rate limit hit'
log.error('upstream failed', err) // → issue (level=error): captureException(err) — Error в args; иначе captureMessage
```

Что именно уходит в Sentry — раздел «Логгер: что уходит в Sentry (модуль ≥ 0.17.0)»; код — `src/runtime/utils/logger.ts` и `logger-report.ts`.

### `defineSentryTask({ meta, run })`

```ts
export default defineSentryTask({
  meta: { name: 'amo-sync', description: 'Sync Amo entities' },
  async run({ logger }) {
    logger.info('sync start')
    return { synced: 5 }
  },
})
```

Обёртка над Nitro `defineTask`: даёт `run` логгер с тегом `task:<name>`. Catch внутри — error не пробрасывается: `logger.error` заводит issue (тег `source: task:<name>`), задача возвращает `{ result: 'error', message }`; при успехе — `{ result: 'success', ...данные }`. Спанов, trace'ов и Sentry Crons нет (до 2.0.0 были `startNewTrace`, `startSpan` и `withMonitor` по `meta.cron`).

## Sub-path exports (явный import)

```ts
// Bull: упавшая задача очереди → Sentry (opt-in: peer-dep bull)
import { withSentryConsumer } from '@mttzzz/nuxt-sentry/queue'

// Client logger (app/, не auto-import)
import { createLogger } from '@mttzzz/nuxt-sentry/logger/client'
```

`withSentryConsumer(queueName, job, fn)` — обёртка обработчика задачи Bull: ошибка `fn` уходит в Sentry (`captureException`) и пробрасывается дальше, повторы остаются за Bull. Без спанов только само событие говорит, какая очередь и какая задача упали, поэтому оно несёт тег `queue.name` (имя очереди) и контекст `job`: `id`, `name` (имя именованного обработчика Bull) и `attemptsMade` (сколько попыток уже сделано). Данные задачи (`job.data`) в событие не попадают: категория `queues` в `dataCollection` выключена. Спанов `queue.publish` / `queue.process`, продолжения trace и полей `_sentryTrace` / `_sentryBaggage` / `_sentryPublishedAt` в данных задачи нет (до 2.0.0 были).

## Логгер: что уходит в Sentry (модуль ≥ 0.17.0)

`createLogger(tag)` — серверный (`@mttzzz/nuxt-sentry/logger`, auto-import) и браузерный (`@mttzzz/nuxt-sentry/logger/client`) — заводит issue **сам**, а не через `captureConsoleIntegration`. До 0.17.0 `warn`/`error` писали в console, а issue создавала интеграция, и это ломало заголовки: она склеивает аргументы через `String()`, поэтому объект становился `[object Object]`, а при `Error` среди аргументов брала для issue только его и теряла `[tag] сообщение`. claims.pushka.biz, CLAIMS-PUSHKA-BIZ-1B: `console.error: [jobs] pg-boss: error [object Object]`, причина («server shutting down (Queue: …)») лежала только в Extra Data, а в Telegram приходит один заголовок.

| Вызов                                           | Что уходит в Sentry                                                                                                                                                            |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `warn` / `error`, среди аргументов нет `Error`  | `captureMessage`: заголовок `[tag] сообщение: причина`, `level` `warning` / `error`, тег `source: tag`, extra `{ message, args }`, стек места вызова; fingerprint не задаётся  |
| `warn` / `error`, среди аргументов есть `Error` | `captureException(error)` — первый `Error`: настоящий стек и группировка по умолчанию, заголовок — сама ошибка; тег `source: tag`, extra `{ logger: '[tag] сообщение', args }` |
| `info`                                          | console + breadcrumb `level: info` (контекст, не issue)                                                                                                                        |
| `debug`                                         | только console, в production молчит                                                                                                                                            |

- **Причина в заголовке.** Сообщение первого `Error` среди аргументов; иначе поле `error` первого обычного объекта среди аргументов: строка как есть, у `Error` или объекта — их `message`. `logger.error('pg-boss: error', { error: text })` даёт `[jobs] pg-boss: error: server shutting down (Queue: emails.send, Worker: <uuid>)`. Берётся только первая строка, пробелы схлопываются, UUID заменяются на `<uuid>`, длина — до 120 знаков (обрезка кончается «…»). Других источников причины нет: строка в аргументах (`logger.error('x', String(err))`) и поле с другим именем (`{ err }`) остаются только в extra `args`.
- **Группировка — по стеку места вызова**, как до 0.17.0. fingerprint не задаётся: Sentry группирует message-событие по стеку единственного потока (`threads`), который логгер снимает у места вызова (`attachStacktrace: true` в init модуля плюс синтетическое исключение, `Error.stackTraceLimit` = 50). Причина и текст сообщения живут только в заголовке и extra, поэтому интерполированные значения (id, email, `String(err)`) один issue не дробят. Следствие: одно сообщение из двух мест вызова — две issue, разные сообщения и причины из одного места — одна. У варианта с `Error` группировка по умолчанию — по стеку ошибки.
- **Консоль.** Строка прежняя: `[tag]`, сообщение, аргументы — но пишется мимо console-инструментации SDK (`consoleSandbox` из `@sentry/core`), поэтому `captureConsoleIntegration` второго issue по тому же вызову не заводит: одно событие на вызов. Интеграция остаётся включённой для чужого `console.warn/error` (сторонние библиотеки, Vue). Console-breadcrumb SDK строки логгера тоже не видит, поэтому логгер кладёт его сам — той же формы (category `console`, `data.arguments`, сообщение — заголовок): контекст соседних событий и консоль в Session Replay остаются.
- **Стек.** Событие без `Error` несёт стек вызывающего: кадры логгера отрезаны `Error.captureStackTrace` (V8, JavaScriptCore); этот стек — ключ группировки. В Firefox метода нет: стек идёт целиком, кадры логгера в нём постоянны, а места вызова различаются глубже, так что группировка не страдает (culprit — кадр логгера).
- **Выключено.** `SENTRY_DISABLED=1`, localhost, dev, страница из `client.disabledRoutes` — только console: ни события, ни крошки.
- **Одна копия `@sentry/core`.** `consoleSandbox` снимает инструментацию той копии ядра, что её поставила. При двух копиях (дрейф версий `@sentry/*`, см. «Установка») строка логгера дошла бы до `captureConsoleIntegration`, и по каждому вызову было бы два события. Версии `@sentry/*` держать одной.
- **Размер клиентской сборки (≥ 0.18.1).** Браузерный логгер берёт у `@sentry/vue` четыре функции — `addBreadcrumb`, `captureException`, `getCurrentScope`, `isEnabled` — поимённым импортом. До 0.18.1 он передавал в `sendLoggerReport` пространство имён `import * as Sentry` целиком: такой объект обязан содержать все экспорты модуля, и сборщик оставлял в entry каждой страницы весь `@sentry/browser` — replay (rrweb), feedback, replayCanvas, profiling, flag-интеграции. Замер ai.pushka.biz (в собранном dist заменена одна эта строка): начальный JS страницы, 101 файл, 1 905 393 → 1 641 410 байт raw и 601 994 → 516 736 gzip (−264 КБ / −85 КБ, −14 %). Выигрыш получает каждый проект, который импортирует `@mttzzz/nuxt-sentry/logger/client` в клиентский код; менять в нём ничего не нужно, достаточно обновить модуль. Возврат утечки ловит e2e `test/e2e/client-logger-bundle.test.ts`: настоящая сборка фикстуры, чей клиентский код вызывает `createLogger`, и поиск `feedbackIntegration` / `replayCanvasIntegration` в клиентских чанках. Серверный логгер на размер не влияет: на сервере `@sentry/*` лежат в `node_modules` сборки.

Первый деплой с 0.17.0 разово перегруппирует часть событий: warn/error без `Error` в аргументах раньше приходили исключением `console.<level>` (группировка по его стеку и типу), теперь это message-событие со стеком в `threads` — хеш группировки другой, и повторяющиеся предупреждения заведут новые issue; старые перестанут получать события, их можно закрыть. События с `Error` по-прежнему идут `captureException(error)` с тем же стеком и типом. Заголовки новых issue — `[tag] сообщение[: причина]`, а не `console.error: …`.

`LoggerSink` (аргумент `createLoggerWithSink`): вместо `withSourceScope` — `capture(report)`; console-breadcrumb для `warn`/`error` кладёт он же (в боевом sink'е — `sendLoggerReport` из `logger-report.ts`).

## Error pipeline customization

В `nuxt.config.ts`:

```ts
sentry: {
  dsn: '...',
  project: '...',

  // Path к модулю с default export — функция (error) → boolean
  // false → событие НЕ шлётся в Sentry (после default 4xx-skip)
  errorReportFilter: '~~/server/utils/error-filter',

  // Path к модулю с default export — функция (error, event) → { extra?, tags? }
  // Merge'ится поверх default extras (url/method/headers/cause/appData)
  errorReportEnricher: '~~/server/utils/error-enricher',
}
```

**Важно про путь:** в Nuxt 4 `~/` указывает на `app/`, `~~/` — на корень проекта. Поскольку filter/enricher живут в `server/`, используйте `~~/server/...`. Pkg валидирует существование файла на этапе module setup и кидает понятную ошибку, если path не резолвится.

Default report: `url`, `method`, `headers` (JSON-serialized), `error.cause` (с AWS-style $metadata), `error.data` (h3 createError data → `appData`). Tag: `source: nitro-error-hook`.

### Заголовки console-issue и прямых captureMessage

`captureConsoleIntegration` шлёт чужие `console.warn/error` (сторонние библиотеки, Vue, прикладные обёртки над console; логгер модуля с 0.17.0 заводит issue сам — см. «Логгер: что уходит в Sentry») синтетическим exception'ом без `type` и с `mechanism.synthetic`, и Sentry титулует такой issue именем функции верхнего `in_app`-фрейма — для обёртки над console это её собственное имя, у всех событий одинаковое (до 0.17.0 так выходило и у sink'а логгера: `output`). `beforeSend` (client + server) прогоняет их через `normalizeConsoleEvent`: ставит `type = console.<level>`, снимает `synthetic` (иначе сервер не кладёт `type` в metadata и заголовок остаётся именем функции) — заголовок становится `console.warn: [tag] сообщение` — и гасит `in_app` у фреймов обвязки (`output`, `withSourceScope`, `warn`/`error`…), чтобы culprit указывал на вызывающий код.

Группировка — по стеку вызывающего, поэтому стек синтетического исключения обязан до него доставать: `Error.stackTraceLimit` поднят до 50 (`instrument.server.ts`, `plugin.client.ts`). С дефолтными 10 кадрами обвязка `captureConsole` + `withSourceScope` + sink (так звался sink логгера до 0.17.0) съедала стек целиком, все `logger.error` приложения приходили с одинаковым «system-only» стеком и слипались в один issue (ai.pushka.biz, AI-PUSHKA-BIZ-5J: три разных сообщения в одном issue). Текст сообщения в группировке не участвует — интерполированные идентификаторы в нём безопасны. С 0.17.0 событие логгера несёт стек вызывающего, снятый самим логгером (`Error.captureStackTrace`), и группируется по нему же: fingerprint не задаётся, текст сообщения в группировке по-прежнему не участвует; лимит в 50 кадров нужен и ему, и console-событиям чужого кода.

Первый деплой после обновления разово перегруппирует существующие console-issue: старые перестанут получать события, заведутся новые с читаемыми заголовками.

Прямой `Sentry.captureMessage(text, { level, fingerprint, … })` под тем же `attachStacktrace: true` уезжает той же формой (typeless synthetic exception, mechanism `generic`) — и без нормализации сервер титулует issue именем функции crash-location (ai.pushka.biz AI-PUSHKA-BIZ-5Q: «announceFeedback» вместо «Обратная связь от …»). `normalizeMessageEvent` переносит стек в `threads` (как `attach_stacktrace` в sentry-python): событие становится message-событием, заголовок — первая строка сообщения, стек виден в issue, группировка — по стеку вызывающего либо по переданному `fingerprint`. Так приходят и warn/error логгера модуля без `Error` в аргументах (≥ 0.17.0): без fingerprint, группировка — по стеку места вызова. Console-события и настоящие исключения не трогаются.

## Сбои загрузки чанков: `app:chunk-reload-blocked`

`@mttzzz/nuxt-stale-deploy-guard` на сбой загрузки чанка всегда гасит ошибку (`preventDefault()` у `vite:preloadError` — импорт резолвится в `undefined`), сверяет build-id HEAD-пробами и перезагружает страницу, только если билд устарел. Всё остальное раньше было немым: vue-router бросал «Couldn't resolve component», `ignoreErrors` (`STALE_CHUNK_PATTERNS`) дропал все захваты, пробы видели тот же build-id — пользователь на ошибке, в Sentry ноль. Так прошёл инцидент ai.pushka.biz 15.10.2026: iPhone на iOS 16.0.2 (WebKit без import maps) открывал инвайт и получал `500 Module specifier '#entry' …`.

Теперь каждый исход «guard проглотил сбой и перезагрузки НЕ будет» guard сообщает событием `window` `app:chunk-reload-blocked` (`CustomEvent`, `detail.reason` — причина), а nuxt-sentry отправляет его в Sentry. Нужна версия guard, которая это событие диспатчит; с более старой слушатели просто ничего не получат.

Отдельный исход — `retry-failed` (guard ≥ 0.6.0): страница не загрузилась ДО `app:mounted`. Guard один раз сам перезагружает страницу (маркер `sdg-retry` в URL); если сбой повторился, он показывает экран «Страница не загрузилась» и диспатчит `retry-failed` — один раз за загрузку страницы. `detail.kind` — что не загрузилось: `chunk` (чанк страницы) или `entry` (`<script type="module">` точки входа); `detail.error` и `detail.url` (адрес не загрузившегося скрипта) есть, если guard их знает. Первый сбой, закончившийся успешной перезагрузкой, не диспатчится — такие перезагрузки считаются по логам шлюза по `sdg-retry=`.

**Версии идут парой.** `retry-failed` диспатчит guard ≥ 0.6.0, а отправляет nuxt-sentry ≥ 0.11.0: nuxt-sentry < 0.11.0 молча отбрасывает неизвестный `reason`, так что guard 0.6.0 с ним отчёта не даёт; nuxt-sentry 0.11.0 с guard < 0.6.0 просто не получает этого события. Обновляйте оба пакета вместе.

**`not-stale` — breadcrumb, а не issue (модуль ≥ 0.18.0).** Исход «ни одна проба не увидела чужой build-id»: чанк не грузится при актуальном билде (сеть, VPN, моргнувший CDN, блокировщик), а вкладка жива. До 0.18.0 он заводил issue уровня `error`. Sentry AI-PUSHKA-BIZ-8Q: четыре события с 05.11.2026 — два сбоя prefetch при переключении VPN, один сбой CDN и одна ошибка исполнения модуля в Safari 17.5 (shiki: `.bytes is not a function`), которую guard проглотил и выдал за сбой загрузки. Теперь плагин вместо `Sentry.captureEvent` вызывает `Sentry.addBreadcrumb`:

- `category: 'chunk-reload'`, `level: 'warning'`, `message` — прежний заголовок «Чанк не загрузился, билд актуален». В `data`: `error` — `{ name, message }` (`name` — если оно есть у ошибки; сообщение в одну строку не длиннее 200 символов, как у тега `chunk.error`; стека нет), `probes` и `buildId`. Ни события, ни issue, ни оповещения: запись остаётся в ленте вкладки и уезжает с её настоящими событиями как контекст «до этого уже падал чанк, билд актуален»;
- одна запись на загрузку страницы (дедуп в памяти, как у событий). Guard повторяет исход на каждую следующую ошибку чанка, а лента breadcrumbs — кольцо на 100 записей (`maxBreadcrumbs`), общее с console, navigation и fetch: пачка одинаковых записей вытеснила бы из неё нужный контекст;
- `category` — не `console`: `staleChunkFilter` guard'а дропает событие, если в последние 5 с в ленте был console.error про stale-chunk, а запись `chunk-reload` за такой не считается (тест на настоящем клиенте проверяет, что следующее событие вкладки доходит);
- просто понизить уровень события до `warning` было бы мало: Telegram-оповещения Sentry срабатывают на first_seen, regression и reappeared без фильтра по уровню.

**С `not-stale` версии тоже идут парой:** nuxt-sentry ≥ 0.18.0 — с guard ≥ 0.10.0. То, на чём человек застревает, закрывает guard 0.10.0 и сообщает другими исходами: упавший переход он перезагружает вторым путём (документ с `sdg-retry`, адреса ассетов — с собственного origin вместо CDN), сбой старта ведёт его inline-скрипт (автоповтор, затем экран «Страница не загрузилась» и `retry-failed`), а ошибки исполнения модуля он больше не глотает — они приходят в Sentry настоящими ошибками. Guard < 0.10.0 глотает и их, выдавая за `not-stale`: с nuxt-sentry ≥ 0.18.0 такая ошибка осталась бы breadcrumb'ом, то есть невидимой. Обновляйте оба пакета вместе.

### Что появится в Sentry

| `reason`              | Заголовок issue                              | `level`   | Исход                                                                                       |
| --------------------- | -------------------------------------------- | --------- | ------------------------------------------------------------------------------------------- |
| `unsupported-browser` | Браузер без import maps                      | `warning` | В браузере нет import maps: приложение не стартует, guard показывает экран-заглушку         |
| `not-stale`           | — (breadcrumb, не issue)                     | `warning` | Ни одна проба не увидела чужой build-id: деплоя нет, а чанк не грузится (сеть, блокировщик) |
| `circuit-breaker`     | Чанк не загрузился, перезагрузки исчерпаны   | `error`   | Guard хотел перезагрузить страницу, circuit breaker запретил                                |
| `cooldown`            | Чанк не загрузился сразу после перезагрузки  | `error`   | Проверка пропущена: идёт cooldown после reload                                              |
| `no-build-id`         | Чанк не загрузился, build-id неизвестен      | `error`   | У клиента нет build-id, сверять нечего                                                      |
| `retry-failed`        | Страница не загрузилась и после перезагрузки | `error`   | Сбой до `app:mounted` повторился после перезагрузки guard'а (`kind`: `chunk` / `entry`)     |

Пункты ниже — про события: у `not-stale` (breadcrumb) нет ни issue, ни тегов, ни `contexts.chunk`.

- **Одна issue на причину:** `fingerprint: ['chunk-reload-blocked', reason]`; у `retry-failed` — `['chunk-reload-blocked', 'retry-failed', kind]` (сбой entry и сбой чанка — разные issue). Плагин шлёт одно событие на `reason` за загрузку страницы (дедуп в памяти) — повторы одной причины квоту не тратят.
- **Теги:** `chunk.reason`; `chunk.kind` — только у `retry-failed` (`chunk` / `entry`); `chunk.error` — первые 200 символов сообщения исходной ошибки в одну строку (если она есть); `chunk.missing` — только у `unsupported-browser` (`importmap`).
- **`contexts.chunk`:** `reason`; исходная ошибка `{ name, message, stack }` (текст и стек — до 2000 символов); `probes`, `buildId`, `attempts`, `windowMs` — те, что есть у причины; у `retry-failed` ещё `kind` и `url` (адрес не загрузившегося скрипта, до 2000 символов).
- **Кто отправляет:** `circuit-breaker`, `cooldown`, `no-build-id` — плагин (SDK); `not-stale` — тоже плагин, но breadcrumb'ом, а не событием; `unsupported-browser` — ранний beacon (приложение там не стартует); `retry-failed` — **только** ранний beacon. Reporter плагина `retry-failed` игнорирует: Nuxt стартует первую навигацию раньше клиентских плагинов, поэтому SDK к событию может быть не поднят, а при поднятом SDK второй отправитель дал бы дубль.
- **Исходная ошибка не уходит как `exception`/`cause`:** её текст совпадает с `STALE_CHUNK_PATTERNS`, и `ignoreErrors` срезал бы событие тем же способом, что обнулил репорты в инциденте. Поэтому она лежит только в контексте и теге, а заголовки issue собственные — ни один не матчится `buildIgnoreErrors()` (проверяет тест).
- **Мимо `staleChunkFilter`:** фильтр guard'а дропает событие, если в последние 5 с в breadcrumbs был console.error про stale-chunk, а отчёт приходит как раз следом за таким console.error. Композитный `beforeSend` (`createClientBeforeSend`) пропускает событие с тегом `chunk.reason` мимо этого фильтра; остальную нормализацию оно проходит как обычно.
- **Не шлются** (контракт guard): пропуск проверки из-за уже идущей верификации (исход отправит она) и вердикты опроса `verifyConvergedAndReload`.

### Ранний beacon: браузеры без import maps, `retry-failed` и watchdog

Три исхода случаются, когда клиентского SDK нет или он ещё не поднят, и плагин отправить событие не может:

- **Браузер без import maps** (WebKit < 16.4): приложение не стартует — Nuxt 4.1+ кладёт entry в `<script type="importmap">` под ключом `#entry`, импорт падает, `Sentry.init` не выполняется.
- **`retry-failed`**: страница не загрузилась до `app:mounted` и после перезагрузки. Чанк страницы импортируется при первой навигации, которую Nuxt стартует раньше клиентских плагинов (в том числе этого модуля), а entry мог не скачаться вовсе.
- **`app:load-timeout`** (watchdog, guard ≥ 0.7.0): приложение не смонтировалось за отведённое время (по умолчанию 45 с; с guard ≥ 0.8.0 считается только видимое время) — приложение не загрузилось. SDK не поднят по определению: не загрузилось то, что его поднимает.

Поэтому в production-сборке модуль добавляет в `<head>` небольшой inline-скрипт (≈8,5 КБ, ≈2,9 КБ gz), которому SDK не нужен:

- слушает то же `app:chunk-reload-blocked` и реагирует **только** на `reason: 'unsupported-browser'` (его диспатчит inline-скрипт guard ≥ 0.5.1 в конце `<body>` сразу после `window.stop()`, так что запрос-отчёт остановкой не обрывается) и на `reason: 'retry-failed'` с `kind` `chunk` или `entry` (guard ≥ 0.6.0, когда страница не загрузилась и после перезагрузки); detail с другим `kind` и остальные причины игнорируются — их шлёт плагин (у `not-stale` — breadcrumb'ом);
- отдельно слушает `app:load-timeout` (watchdog'а, guard ≥ 0.7.0) — и только его;
- собирает envelope сам и отправляет `navigator.sendBeacon(tunnelEndpoint, body)`; если `sendBeacon` нет, он вернул `false` или бросил — `fetch(tunnelEndpoint, { method: 'POST', body, keepalive: true })`. Заголовок envelope: `event_id`, `sent_at` и `dsn` — DSN обязателен: tunnel пересылает тело в `…/api/<projectId>/envelope/` без ключа;
- событие то же, что у SDK-пути (заголовок, `level`, `fingerprint`, теги и `contexts.chunk` строит общая `toChunkReloadBlockedEvent`, при сборке её результат вшивается в скрипт — по шаблону на `unsupported-browser` и на каждый `kind` у `retry-failed`), плюс то, что известно только в браузере: `request.url`, `request.headers['User-Agent']` (по нему Sentry определяет браузер и ОС), `release`, `environment: production`, `sdk: { name: 'nuxt-sentry.early-beacon', version }`, а из `detail` — исходная ошибка `detail.error` (Error-подобный объект, строка или любое значение: тег `chunk.error` и `contexts.chunk.error` по тем же правилам, что у SDK-пути, тест сверяет оба пути на одних данных) и адрес скрипта `contexts.chunk.url` (`detail.url`). IP клиента дописывает tunnel;
- DSN, `tunnelEndpoint`, `release`, `excludeLocalhostInProd`, паттерны `client.disabledRoutes` (источниками RegExp) и версия пакета вшиваются при сборке; скрипт кладётся в `app.head.script` с ключом `nuxt-sentry-early-beacon` и `tagPosition: 'head'` — раньше bodyClose-скрипта guard, который диспатчит событие, и раньше entry `<script type="module">` (e2e-тест фикстуры проверяет порядок в собранном HTML);
- одно событие на `reason` за загрузку страницы (не больше одного `unsupported-browser`, не больше одного `retry-failed` и не больше одного `app:load-timeout`);
- **выключен:** в dev (скрипта нет в HTML — `nuxt.options.dev`); на `localhost`/`127.0.0.1`/`::1`/`0.0.0.0` при `excludeLocalhostInProd: true` (тот же список хостов, что у клиентского SDK); на документе, чей путь подпал под `client.disabledRoutes` (скрипт не подписывается ни на одно событие — раздел «Страницы без клиентского Sentry»); в test-image'ах (`runtimeConfig.testMode`, `SENTRY_DISABLED=1`) tunnel отвечает `204` без форварда — как и для SDK.

Экраны («Версия iOS устарела» / «Браузер устарел» и «Страница не загрузилась») рисует guard, а не этот модуль. Текст скрипта — ES5, тест проверяет его парсером `acorn` с `ecmaVersion: 5` и исполняет в окружении без SDK.

### Watchdog «приложение не загрузилось за N с»: `app:load-timeout`

Guard ≥ 0.7.0 ставит в свой inline-скрипт в `<head>` таймер: если приложение не смонтировалось за `timeoutMs` (по умолчанию 45 с) — приложение не загрузилось. Раньше это была тишина: страница висит (или висит пустой экран), а Sentry молчит — клиентский SDK не поднялся, ведь не загрузилось то, что его поднимает.

Guard ≥ 0.8.0 и nuxt-sentry ≥ 0.13.0 меняют watchdog в трёх местах: (1) таймер считает только **видимое** время — скрытая, замороженная или уснувшая вкладка в порог не входит, а вкладка, которая так и не стала видимой, отчёта не даёт; (2) отчёт несёт минимальный набор для поиска причины; (3) Sentry делит отчёты на issue по стадии, а у сетевой стадии — ещё и по хосту. Поводом стал разбор KP-MODMB-COM-1J: 4 из 10 событий оказались скрытыми или замороженными вкладками (восстановление сессии Chrome из девяти фоновых вкладок, вкладка Android, замороженная на две минуты), одно — медленной мобильной сетью, а пять — настоящей мёртвой загрузкой iPhone Safari, до которой дошли только HTML и `legacy-polyfills.js`. Ровно такую сигнатуру даёт зависший `<link rel="stylesheet">` в `<head>` (CSS шрифтов или `entry.css` с CDN): `readyState` остаётся `loading`, `#__nuxt` не появляется, ошибок нет — без причины в отчёте такие события не отличить.

Guard диспатчит window `CustomEvent` `app:load-timeout` с detail:

| Поле                            | Значение                                                                                                                                                             |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reason`                        | `'load-timeout'`                                                                                                                                                     |
| `timeoutMs`                     | порог **видимого** ожидания (опция guard'а `loadTimeoutMs`); у guard 0.7.0 — время по часам                                                                          |
| `visibleMs`                     | видимое время, набежавшее к моменту отчёта (≥ `timeoutMs`)                                                                                                           |
| `hiddenMs`                      | `max(0, elapsedMs - visibleMs)`: время, пока вкладка была скрыта, заморожена или спала                                                                               |
| `elapsedMs`                     | сколько прошло по часам с момента исполнения inline-скрипта guard'а                                                                                                  |
| `url`                           | адрес страницы (`location.href`)                                                                                                                                     |
| `kind?`                         | `chunk` \| `entry` — сбой до монтирования, который скрипт видел до отчёта                                                                                            |
| `stage`                         | `network` — не пришли критичные ресурсы (`pending` не пуст) или сам документ ещё стримится (`readyState` = `loading`); `boot` — всё пришло, приложение не стартовало |
| `host?`                         | только у `network`: хост первого зависшего ресурса; ждать нечего, а документ стримится — хост самой страницы                                                         |
| `readyState`                    | `document.readyState` на момент отчёта                                                                                                                               |
| `online`                        | `navigator.onLine` (`true`, если свойства нет)                                                                                                                       |
| `pending`                       | до 5 зависших критичных ресурсов в порядке документа, каждый — `host + pathname` (без query и hash), до 120 символов                                                 |
| `pendingCount`, `criticalCount` | сколько критичных ресурсов зависло и сколько их всего в документе                                                                                                    |
| `vueMounted`                    | в документе есть элемент с `[data-v-app]`: Vue смонтирован, а плагин guard'а о монтировании не сообщил                                                               |
| `domContentLoaded`              | наступил ли `DOMContentLoaded` до отчёта (guard ≥ 1.1.0); `false` при `readyState` = `complete` — загрузку остановили до запуска entry, а не завис старт             |
| `errors`                        | до 3 первых ошибок до монтирования (runtime-ошибки и `unhandledrejection`): `{ message, source? }`, `source` — `host + pathname:line:col`                            |

Критичные ресурсы — `<link rel="stylesheet">` (кроме `alternate`, `disabled` и не подходящих по `media`), `<link rel="modulepreload">` и `<script src>` (кроме классических `async` и `nomodule`); `prefetch`, `preload`, `icon` и `preconnect` не критичны. Зависшим считается ресурс, которого нет в Resource Timing; без него `pending` пуст.

Событие в Sentry:

| Поле            | Значение                                                                                                                                                                                                                                                                            |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `message`       | `network`: «Приложение не загрузилось за 30 с: не пришли ресурсы (fonts.googleapis.com)»; `boot`: «Приложение не загрузилось за 30 с: сбой при старте»; N = `round(timeoutMs / 1000)`                                                                                               |
| `level`         | `error` у всех стадий                                                                                                                                                                                                                                                               |
| `fingerprint`   | `network`: `['app-load-timeout', 'network', host]`; `boot`: `['app-load-timeout', 'boot']`                                                                                                                                                                                          |
| `tags`          | `load.timeoutMs`, `load.visibleMs`, `load.hiddenMs`, `load.elapsedMs`, `load.pendingCount` (числа строками); `load.stage`; `load.host` (только `network`); `load.readyState`; `load.online`, `load.vueMounted`, `load.domContentLoaded` (`true` / `false`); `load.kind` (если есть) |
| `contexts.load` | все валидные поля detail: числа, `url`, `kind`, `stage`, `host`, `readyState`, `online`, `vueMounted`, `domContentLoaded`, `criticalCount`, `pending` (массив строк), `errors` (массив `{ message, source? }`)                                                                      |

- **Одна issue на стадию, у `network` — ещё и на хост.** «Не пришёл CSS шрифтов» (чужой CDN) и «не пришёл entry с нашего CDN» — разные причины с разными владельцами, а «приложение не стартовало при целых ресурсах» — третья. Остальное (`visibleMs`, `hiddenMs`, `elapsedMs`, `url`, `pending`, `readyState`, `online`, `vueMounted`, `domContentLoaded`, `errors`) на fingerprint не влияет: оно лежит в тегах и в контексте. Заголовок зависит от `timeoutMs` (число секунд), стадии и хоста.
- **Остановленная загрузка и зависший старт.** Стадия `boot` не отличает сбой старта от остановленной загрузки: если страницу остановили (`window.stop()`, кнопка «Стоп» браузера) уже после получения ресурсов, `readyState` = `complete`, `pending` пуст, а `DOMContentLoaded` не наступил и entry не исполнился — отчёт выглядит как «сбой при старте» (KP-MODMB-COM-1N). Различает их флаг `domContentLoaded` (guard ≥ 1.1.0): `false` при `readyState` = `complete` — загрузку страницы остановили до запуска entry, `true` — страница дошла до `DOMContentLoaded`, остановки не было. Флаг — только тег `load.domContentLoaded` и ключ контекста `domContentLoaded` (`true` / `false`): заголовок, fingerprint и стадия не меняются, issue группируются как раньше; остановленные загрузки ищутся по `load.domContentLoaded:false`. Нет поля (guard ≤ 1.0.0) или оно не boolean — нет ни тега, ни ключа.
- **Хост.** Валидный `host` — непустая строка; в заголовок, fingerprint и тег `load.host` он идёт одной строкой без краёв и не длиннее 200 символов (лимит значения тега), в контексте — до 2000. Если у `network` валидного хоста нет, в заголовке и fingerprint стоит `unknown`, а тега и ключа контекста `host` нет. У `boot` и без стадии поле `host` игнорируется.
- **Общий заголовок.** Если `timeoutMs` — не положительное конечное число, число в заголовке пропадает, уточнение остаётся: «Приложение не загрузилось: сбой при старте».
- **Detail guard 0.7.0 (без `stage`) даёт прежний отчёт:** заголовок «Приложение не загрузилось за 45 с», fingerprint `['app-load-timeout']` (одна issue), теги `load.timeoutMs`, `load.elapsedMs`, `load.kind` (если есть), контекст `timeoutMs`, `elapsedMs`, `kind?`, `url?`. Так же читается detail с неизвестным или не строковым `stage`: уточнения и хоста нет, остальные валидные поля попадают в отчёт.
- **Поля проверяются независимо.** Битое или отсутствующее поле (не конечное число, не строка, не boolean, не массив) просто не попадает в отчёт и не ломает остальные. В `pending` пропускаются не строки, в `errors` — записи без строкового `message`, а нестроковый или пустой `source` отбрасывается один. Пустые `pending` и `errors` остаются пустыми массивами.
- **Лимиты.** Значения тегов `load.host` и `load.readyState` — до 200 символов; текст в контексте (`url`, `host`, `readyState`, элементы `pending`, `message` и `source` ошибок) — до 2000.
- **Кто отправляет:** **только** ранний beacon. SDK-путь (плагин) это событие не слушает вовсе: приложение к этому моменту не смонтировалось, значит клиентский SDK не поднят, а при поднятом SDK второй отправитель дал бы дубль. Скрипт собирает событие сам, теми же правилами, что `toLoadTimeoutEvent`: тест сверяет оба пути на одних и тех же detail (`network`, `boot`, detail guard 0.7.0, битые поля).
- **Один отчёт на документ.** Guard диспатчит событие один раз в момент, когда порог видимого ожидания достигнут, — без отложенных дополнений и отправки на `pagehide`; beacon тоже шлёт не больше одного `app:load-timeout` за загрузку страницы.
- **Версии идут парой.** Watchdog диспатчит guard ≥ 0.7.0, а отправляет nuxt-sentry ≥ 0.12.0: nuxt-sentry < 0.12.0 не знает про это window-событие и молча его игнорирует, так что guard 0.7.0 с ним отчёта не даёт; nuxt-sentry 0.12.0 с guard < 0.7.0 просто не получает этого события. Стадии и диагностика — guard ≥ 0.8.0 и nuxt-sentry ≥ 0.13.0: nuxt-sentry 0.12.0 читает у нового detail только `timeoutMs`, `elapsedMs`, `kind` и `url` — получится одна issue `['app-load-timeout']` без причины, а nuxt-sentry 0.13.0 с guard 0.7.0 даёт прежний отчёт (см. выше). Флаг `domContentLoaded` — guard ≥ 1.1.0 и nuxt-sentry ≥ 2.1.0: nuxt-sentry < 2.1.0 это поле не читает (отчёт прежний, без него), а nuxt-sentry ≥ 2.1.0 с guard ≤ 1.0.0 просто не получает его — тега и ключа контекста нет. Обновляйте оба пакета вместе.

## Страницы без клиентского Sentry: `client.disabledRoutes`

Публичные страницы, которые открывают посторонние посетители (у kp.modmb.com — карточка клиента `/clients/**`), дают много клиентских issue из окружения, которое не починить правкой кода: встроенные браузеры мессенджеров, кошельки, приватный режим, нестабильная сеть. Такой сигнал не ведёт к правке, зато шумит и тратит квоту. Для этих страниц клиентский Sentry можно выключить целиком:

```ts
sentry: {
  // …
  client: { disabledRoutes: ['/clients/**'] }, // default: []
}
```

Серверный Sentry (`instrument.server`, nitro error hook, tunnel) опция не трогает: ошибки сервера на тех же страницах приходят как обычно. Страницы, которых нет в списке, работают под полным клиентским Sentry.

### Синтаксис паттернов

Как у routeRules Nitro, но только целыми сегментами пути:

| Паттерн         | Совпадает                                               | Не совпадает                                       |
| --------------- | ------------------------------------------------------- | -------------------------------------------------- |
| `/clients`      | `/clients`                                              | `/clients/`, `/clients/abc`, `/clientsx`           |
| `/clients/*`    | `/clients/abc`                                          | `/clients`, `/clients/`, `/clients/a/b`            |
| `/clients/**`   | `/clients`, `/clients/`, `/clients/abc`, `/clients/a/b` | `/clientsx`, `/client`, `/x/clients/abc`           |
| `/users/*/edit` | `/users/42/edit`                                        | `/users/edit`, `/users//edit`, `/users/42/43/edit` |

- `*` — ровно один непустой сегмент. `**` — только последним сегментом (`…/**`): этот префикс и всё, что под ним, включая сам префикс; `/**` — любой путь.
- Всё остальное — литерал: `.`, `+`, `(`, `[`, `$` и прочие знаки регулярок экранируются.
- `*` или `**` внутри сегмента (`/a*`) и `**` не в конце пути не поддерживаются: это ошибка при setup модуля — и в сборке, и при старте dev (`[nuxt-sentry] sentry.client.disabledRoutes: unsupported pattern …`), а не молчаливое «не совпало».
- Сверка идёт с `location.pathname` как есть: регистр значим; query и hash в пути нет; завершающий слеш не нормализуется (`/clients` не совпадает с `/clients/`); символы вне ASCII — в закодированном браузером виде (`/%D0%BA…`); `app.baseURL`, если он задан, входит в путь, и паттерн должен его содержать. Паттерн начинается с `/` — иначе он не совпадёт ни с одним путём.
- Паттерны — строки, не RegExp, и фиксируются при сборке: `runtimeConfig` RegExp не сериализует, а beacon вшит в HTML при сборке, так что список не переопределяется на лету и плагин с beacon'ом решают по одному и тому же. Паттерн превращает в источник RegExp одна функция (`runtime/utils/route-patterns.ts`), и плагин, и beacon исполняют этот же текст (`new RegExp(source)` без флагов) — расхождения семантики между ними быть не может.

### Решение принимается один раз на документ

Документ — одна загрузка страницы (SPA-оболочка или серверный рендер). Решение принимается при его старте, по `location.pathname` на этот момент, и позже не меняется:

- документ, загруженный на отключённом пути, не отчитывается никогда — даже если пользователь затем перейдёт по ссылкам SPA на другую страницу;
- документ, загруженный на странице вне списка, продолжает отчитываться и после перехода внутри SPA на отключённый путь.

### Что отключается

На документе с совпавшим путём:

- клиентский плагин возвращается раньше всего остального: нет `Sentry.init` (а с ним ни исключений, ни console-issue, ни Session Replay), не создаётся фильтр guard'а, не подписывается слушатель `app:chunk-reload-blocked`, нет хуков `app:error` / `vue:error`;
- ранний inline-beacon не подписывается ни на одно событие: не уходят ни `unsupported-browser`, ни `retry-failed`, ни watchdog `app:load-timeout`. Цена: о мёртвой загрузке такой страницы Sentry не узнает — её источник тот же beacon;
- stale-deploy-guard от опции не зависит: его экраны и перезагрузки работают, как работали, а события он диспатчит как обычно — их на таком документе просто никто не слушает.

Гейт попадает в inline-скрипт только при непустом списке (≈ +0,2 КБ, ≈ +0,1 КБ gz); без опции текст скрипта байт в байт прежний, а плагин делает одну проверку в самом начале (пустой список не совпадает ни с чем).

Опция появилась в 0.14.0 и пару версий не меняет: guard ≥ 0.8.0 по-прежнему идёт с nuxt-sentry ≥ 0.13.0 (см. «Версии идут парой» выше). От версии guard она не зависит.

## Тесты

```sh
bun run test       # vitest run (unit + e2e fixtures)
bun run test:types # vue-tsc --noEmit
bun run lint       # oxlint
bun run fmt        # oxfmt
```
