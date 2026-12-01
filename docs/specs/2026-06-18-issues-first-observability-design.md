# Issues-first Observability — эталонная Sentry-настройка для всех Nuxt-проектов

**Дата:** 2026-06-18
**Pkg:** `@mttzzz/nuxt-sentry` (текущая 0.6.0 → target 0.7.0)
**Драйвер:** kp.modmb.com (эталон-валидация); раскатка на ai/easy2/vincera — отдельные фазы
**Статус:** дизайн утверждён по двум ключевым решениям, ждёт review спеки → writing-plans
**Поправка 2026-11-29 (0.17.0):** issue по `warn`/`error` логгера заводит сам логгер, а не `captureConsoleIntegration` по его console-строке. §2, §3.3, §6 и §7 приведены к этому решению, причины и правила — в §9. Остальное (catch-all для чужого console, Logs выключены, noise-фильтры) без изменений.
**Поправка 2026-12-01 (2.0.0):** трассировка и Sentry Crons сняты целиком (клиент и сервер): ни спанов, ни транзакций, ни чек-инов. §3.1, §6 и §8 приведены к этому решению, причины и состав изменений — в §10. Остальное (ошибки, console-issue, логгер, replay, tunnel, отчёты о сбоях загрузки) без изменений.

---

## 1. Контекст и цель

Сейчас философия модуля: `consoleLoggingIntegration` гонит `console.warn/error/info` в **Sentry Logs**, а `createLogger().error()` дополнительно делает explicit `captureException` → Issue. Итог: ошибки идут И в Logs, И в Issues (частичный дубль), warn'ы оседают только breadcrumb'ами и **в Issues не попадают**, а Logs зашумлены console-выводом. Дебажить трудно: «страшная» ошибка тонет в Logs, а не заводит actionable Issue.

**Цель (эталон для всех 5 Nuxt-проектов):**

- **Sentry Logs пустые** (фича Logs выключена).
- **Любой `console.warn` / `console.error`** (наш `createLogger`, сырой console, сторонние либы, Vue) → **Issue с максимально полным контекстом** (stacktrace+source-maps, session replay, breadcrumbs, user, `source`-тег).
- **Issues чистые** — известный сторонний/браузерный шум отсекается (иначе catch-all зальёт Issues мусором).
- Легко дебажить: открыл Issue → видишь стек по исходникам + replay-видео + хлебные крошки.

## 2. Ключевые решения (утверждены пользователем)

- **Механизм — A: `captureConsoleIntegration` catch-all.** `captureConsoleIntegration({ levels: ['warn', 'error'] })` на client И server. Любой чужой `console.warn/error` (сырой console, сторонние библиотеки, Vue) → Issue. Логгер модуля с 0.17.0 в этот канал не ходит: `createLogger` сам заводит issue (`captureMessage`/`captureException`), а свою console-строку пишет мимо инструментации SDK (`consoleSandbox`) — дублей нет, ровно одно событие на вызов. До 0.17.0 логгер писал в console внутри `Sentry.withScope`, и issue заводил captureConsole; почему от этого отказались — §9.
- **Logs — выключены.** `enableLogs: false` на client и server; `consoleLoggingIntegration` и `beforeSendLog` удаляются.

Отвергнуто: B (explicit-only через logger) — теряет сырой console.error / сторонние / Vue-warnings, не выполняет «любые». error-only — противоречит «любые варнинги». С 0.17.0 явный capture только у самого логгера, а catch-all для остального остаётся — это не вариант B.

## 3. Архитектура изменений (в модуле `@mttzzz/nuxt-sentry`)

### 3.1. `src/runtime/plugin.client.ts` (@sentry/vue)

- **Убрать** `Sentry.consoleLoggingIntegration({ levels: [...] })` и опцию `beforeSendLog`.
- **Добавить** `Sentry.captureConsoleIntegration({ levels: ['warn', 'error'] })`.
- `enableLogs: true` → **`false`**.
- **Сохранить** (это и есть «полный контекст»): `vueIntegration({ attachErrorHandler: false })`, `replayIntegration(...)`, `attachStacktrace: true`, `normalizeDepth`, `maxValueLength`, `sendDefaultPii`, ручные `app:error`/`vue:error` → `captureException`. До 2.0.0 в списке была и `browserTracingIntegration`: трассировку убрали (§10).
- **`beforeSend`** — скомпоновать: текущий `createSentryStaleChunkFilter()` + новый **noise-filter по стеку** (см. §3.4). Сейчас beforeSend = только stale-chunk; делаем композицию `composeBeforeSend(staleChunkFilter, noiseStackFilter)`.
- `ignoreErrors: buildIgnoreErrors(extraIgnore)` — остаётся (message-based фильтр); теперь применяется к Issues (как и раньше через ignoreErrors, но теперь это основной канал).

### 3.2. `src/runtime/instrument.server.ts` (@sentry/bun)

- **Добавить** `Sentry.captureConsoleIntegration({ levels: ['warn', 'error'] })` в `integrations` (сейчас там только bunServer + redis; серверный console.warn/error сейчас не уходит в Sentry вообще).
- `enableLogs: true` → **`false`**.
- Серверный `beforeSend` отсутствует — добавить тот же noise-stack-filter + (для сервера stale-chunk не нужен) — минимально noise-filter если применимо; на сервере браузерных расширений нет, но сторонний шум возможен. Композиция по аналогии.
- `ignoreErrors` на сервере сейчас не задан — **добавить** `buildIgnoreErrors()` (серверный набор; view-transition/replay не релевантны, но network/манифест — да; вынести релевантное подмножество или переиспользовать общий список — решить в plan).

### 3.3. `src/runtime/utils/logger.ts` + `client-logger.ts` + `logger-report.ts` (с 0.17.0 логгер заводит issue сам)

Семантика уровней (единая server+client):

- `debug` → console-only, off в prod (как сейчас).
- `info` → console + `Sentry.addBreadcrumb({ level: 'info' })` (контекст, НЕ Issue).
- `warn` / `error` (в prod; в dev — только console) → **одно событие на вызов, которое создаёт сам логгер**:
  - среди аргументов нет `Error`: `captureMessage(title, { level, tags: { source: tag }, extra: { message, args } })` со стеком места вызова; fingerprint не задаётся;
  - среди аргументов есть `Error`: `captureException(error, { level, tags: { source: tag }, extra: { logger: '[tag] message', args } })` — настоящий стек и группировка по умолчанию, заголовок — сама ошибка.
- **title** = `[tag] message`, плюс `: причина`, если она есть. Причина — `message` первого `Error` среди аргументов, иначе поле `error` первого обычного объекта среди аргументов (строка как есть, у `Error`/объекта — их `message`). Берётся первая строка, пробелы схлопнуты, UUID → `<uuid>`, длина до 120 знаков с «…» на конце. Пример: `[jobs] pg-boss: error: server shutting down (Queue: emails.send, Worker: <uuid>)`.
- **Группировка — по стеку места вызова**, как в 0.16. fingerprint у captureMessage не задаётся: Sentry группирует message-событие по стеку единственного потока (`threads`), который снимает сам логгер (`attachStacktrace: true` в init модуля + синтетическое исключение, `Error.stackTraceLimit` = 50). Причина и текст сообщения живут только в заголовке и extra: интерполированные значения (id, email, `String(err)`) один issue не дробят. Одно сообщение из двух мест вызова — две issue, разные сообщения и причины из одного места — одна. У варианта с `Error` группировка по умолчанию — по стеку ошибки.
- **Консоль** пишется мимо console-инструментации SDK (`consoleSandbox` из `@sentry/core`) и остаётся побайтово прежней: `[tag]`, сообщение, аргументы. Console-breadcrumb, который SDK завёл бы по этой строке, логгер кладёт сам (та же форма: category `console`, `data.arguments`, сообщение — title): контекст соседних событий и консоль в Session Replay остаются.
- **Стек** captureMessage — вызывающего: кадры логгера срезает `Error.captureStackTrace` (V8, JavaScriptCore; в Firefox стек целиком — кадры логгера в нём постоянны, а места вызова различаются глубже). Этот стек — ключ группировки. `beforeSend` переносит его в `threads` (`normalizeMessageEvent`).
- **`LoggerSink`**: `withSourceScope` заменён на `capture(report)` (breadcrumb + событие; отчёт собирает `buildLoggerReport`); `output`, `addBreadcrumb`, `isProduction` прежние. `createLoggerWithSink(tag, sink)`, `Logger` и `ClientLogger` не менялись; приложения (ai, claims, easy2, kp, mailer, pushka-vpn-admin, vincera) `LoggerSink` и `createLoggerWithSink` не используют (проверено 29.11.2026).
- Когда Sentry выключен (`SENTRY_DISABLED`, dev/localhost, страница из `disabledRoutes`) — логгер пишет только в console, ни события, ни крошки (dev-DX сохранён).

**Инвариант анти-дубля:** на один вызов логгера — ровно одно событие. Его создаёт логгер, а captureConsole строки логгера не видит (`consoleSandbox`); он остаётся для чужого console. Инвариант проверяют тесты на настоящем клиенте SDK и фикстура под Bun (§6). Условие — одна копия `@sentry/core` в приложении: `consoleSandbox` другой копии инструментацию не снимет.

### 3.4. NEW: `src/runtime/utils/noise-stack-filter.ts` (beforeSend по стеку)

Под catch-all message-based `ignoreErrors` НЕ ловит шум, у которого нормальное сообщение, но мусорный стек (пример: браузерное расширение рекурсивно патчит `Object.getOwnPropertyDescriptor` → `RangeError: Maximum call stack size exceeded`, стек из одних анонимных `_getOwnPropertyDescriptor`; message generic → ignoreErrors мимо).

`noiseStackFilter(event): event | null` — дропает event, если **все/подавляющее большинство** фреймов стека:

- из `chrome-extension://` / `moz-extension://` / `safari-extension://` / `<anonymous>`;
- рекурсия одного фрейма (один `function@file:line:col` повторяется N+ раз) — сигнатура extension-патча / бесконечной рекурсии в инжектнутом коде;
- известные расширения (`_getOwnPropertyDescriptor`-self-recursion).
  Возвращает `null` (drop) для таких; иначе event как есть. Покрыто unit-тестами (реальный extension-payload из KP-MODMB-COM-M → drop; настоящий app-error → pass).

Композиция: `composeBeforeSend(...filters)` — прогоняет event через цепочку, первый вернувший `null` дропает.

### 3.5. Context maximization (для «легко дебажить»)

- **`replaysOnErrorSampleRate: 1.0`** — каждый Issue получает replay-видео. Сейчас берётся из `config.replaysOnErrorSampleRate` (runtime/env). Эталон-рекомендация: дефолт 1.0 (per-project env override остаётся). Записать в README как эталон-дефолт.
- Source maps — `@sentry/vite-plugin` уже грузит (release + authToken); проверить что в kp настроено (иначе стек минифицирован).
- Breadcrumbs (console/navigation/fetch/clicks) — Sentry default, остаются. console-breadcrumb сосуществует с captureConsole: один console.error → и breadcrumb (контекст), и Issue.

## 4. kp.modmb.com — валидация (Phase 2)

1. `bun update @mttzzz/nuxt-sentry` (на 0.7.0).
2. **Убрать** из `nuxt.config.ts` паттерн `/_getOwnPropertyDescriptor/` — он был log-only хак (beforeSendLog); теперь extension-шум ловит noise-stack-filter (§3.4) на уровне Issue. (View-transition/manifest/network паттерны остаются — они message-based и валидны для Issues.)
3. `bun fmt + lint:fix + typecheck` + полный suite.
4. **Verify на проде/preview:** (а) Sentry Logs пустые (новых записей нет); (б) `createLogger('x').warn('test')` и `.error('test', new Error())` → Issue с `source: x`, stacktrace, replay; (в) extension-RangeError (issue KP-MODMB-COM-M) больше НЕ заводит Issue (noise-filter дропает); (г) реальная ошибка на `/clients/[id]` → Issue с replay.

## 5. Rollout (Phase 3, отдельные сессии)

Per «single-bump rule» из shared-logger-спеки, но эталон валидируем на kp ПЕРВЫМ. После зелёного kp:

- easy2 / ai / vincera: `bun update` → проверить, что их `console.warn`-сценарии не зашумляют Issues (у ai/easy2 больше raw-логирования — возможно потребуется доп. ignoreErrors/noise-паттерны per-project). Каждый проект — отдельная verify-сессия.
- Изменение в модуле — новый DEFAULT (не opt-in флаг): эталон должен быть единым. Проекты получают новую философию на bump; рассинхрон допустим временно (kp на 0.7.0, остальные на 0.6.0 пока не валидированы).

## 6. Тесты (в модуле)

- `noise-stack-filter.test.ts` — extension-payload (KP-MODMB-COM-M) → null; app-error со здоровым стеком → pass; mixed (часть extension) → решение по порогу.
- `logger.test.ts` — sink с `capture`: warn/error → один `capture(report)` до `output`, info → breadcrumb, debug → off в prod, в dev Sentry не зовётся; стек отчёта начинается с вызывающего.
- `logger-report.test.ts` — title (`Error` в args, `{ error: string }`, `{ error: Error }`, без причины; первая строка, маска UUID, предел 120 знаков), группировка по стеку (отчёт без fingerprint; одно сообщение из двух мест — разные стеки; одно место с разными причинами — тот же стек), `captureException` с extra, `captureMessage` с тегом/extra и без fingerprint, крошка, SDK выключен, чужие аргументы (геттеры, Proxy) логгер не роняют.
- `logger-default-sink.test.ts`, `client-logger.test.ts`, `client-logger-sdk.test.ts` — боевой sink и браузерный логгер: проводка в SDK, строка в console прежняя, captureConsole второго issue не заводит (настоящая инструментация SDK), чужой console по-прежнему становится событием.
- `server-logger.test.ts` — настоящий Sentry 11 под Bun (фикстура `server-logger.ts`): что реально ушло в конверты — заголовок с причиной, отсутствие fingerprint, стек от вызывающего и вся цепочка вызовов, разные кадры у одного сообщения из двух мест и одинаковые у одного места с разными id, ни одного дубля.
- Playground smoke: route с `createLogger('demo').warn(...)` + console.error → проверить через мок-transport, что прилетел Issue (не log), с тегом.
- Существующие тесты (ignore-errors, tunnel) — сохранить. Тест обёртки `instrumentPostgresJs` с 2.0.0 нет: обёртки тоже нет (§10).

## 7. Риски и митигации

| Риск                                            | Митигация                                                                                                                                                                                                                                                     |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Скачок шума: catch-all warn+error зальёт Issues | kp почти не юзает raw console (всё через logger); noise-stack-filter + message-ignoreErrors; на проде Vue-dev-warnings не эмитятся (prod-build), Sentry на localhost выключен. ai/easy2 — отдельная verify (могут потребовать доп. паттерны).                 |
| `withScope` + captureConsole не прокидывает тег | Снято в 0.17.0: тег `source` и extra логгер передаёт в `captureContext` своего события, scope не используется.                                                                                                                                                |
| Дубли (logger explicit + captureConsole)        | Строка логгера идёт мимо инструментации SDK (`consoleSandbox`): captureConsole её не видит. Инвариант проверяют тесты на настоящем клиенте. Условие — одна копия `@sentry/core`.                                                                              |
| Первый деплой 0.17.0: новая группировка         | Разово: warn/error без `Error` раньше были исключением `console.<level>`, теперь — message-событие со стеком в `threads`: хеш группировки другой, повторяющиеся предупреждения заведут новые issue, старые перестанут получать события и закрываются вручную. |
| Группировка по стеку места вызова               | Осознанно (§9): одно сообщение из двух мест — две issue. Текстовый fingerprint раздробил бы issue на каждое интерполированное значение (email, cuid, текст ошибки в сообщении), а каждая новая issue — алерт в Telegram.                                      |
| `ignoreErrors` под старые заголовки             | Сообщение события логгера — `[tag] сообщение[: причина]`, а не `[tag] сообщение аргументы…`: паттерн, ловивший текст из строковых аргументов, перестанет совпадать. При бампе проверить `additionalIgnorePatterns` приложения.                                |
| Изменение бьёт по всем 5 проектам на bump       | Phased: kp первым, остальные не бампают до своей verify-сессии. Dist коммитится, проекты пинят версию.                                                                                                                                                        |
| Потеря Logs как канала                          | Осознанное решение пользователя; всё actionable → Issues, контекст → breadcrumbs/replay.                                                                                                                                                                      |

## 8. Out of scope

- Не трогаем `better-auth-logger.ts` в проектах (адаптер библиотеки).
- Не вводим runtime LOG_LEVEL env (YAGNI, как в shared-logger-спеке).
- Не мигрируем ai/easy2/vincera в этой спеке — только модуль + валидация kp. Их раскатка — Phase 3.
- Не меняем server DB/queue/cron-обвязку. С 2.0.0 этой обвязки нет: DB- и queue-спаны и Crons убраны (§10).

## 9. Поправка 2026-11-29 (0.17.0): issue заводит сам логгер

**Что нашли.** Заголовки событий логгера выглядели как `console.error: [jobs] pg-boss: error [object Object]` (CLAIMS-PUSHKA-BIZ-1B; за 30 дней — семь таких issue: claims, kp, easy2, браузер ai). pg-boss 12 эмитит `error` обычным объектом; kit приложения превращает его в текст и зовёт `logger.error('pg-boss: error', { error: text, suppressed })` — это верно. Дальше логгер писал `console.error('[tag]', message, ...args)`, а issue заводил captureConsole, и у него два свойства: аргументы склеиваются `safeJoin(args, ' ')`, то есть `String()` от объекта даёт `[object Object]`; а если среди аргументов есть `Error`, он зовёт `captureException(error)`, и `[tag] message` пропадает из заголовка. Настоящая причина («server shutting down (Queue: …)») лежала только в Extra Data, а Telegram показывает один заголовок.

**Решение (владелец, 29.11.2026).** `warn`/`error` в prod заводят событие сами (§3.3), captureConsole остаётся для чужого console. Анти-дубль теперь обеспечивает не отсутствие явного capture, как задумывалось в исходных §2/§3.3, а то, что строка логгера идёт мимо инструментации console (`consoleSandbox`). Прежнее условие «logger НЕ зовёт `captureException`» снято: оно отдавало заголовок на откуп captureConsole.

**Группировка (решение 29.11.2026, вариант C).** Сначала рассматривался текстовый fingerprint `[tag] сообщение` (UUID → `<uuid>`, цифры → `#`). Его отвергли: в приложениях (ai, easy2, claims) многие вызовы `warn`/`error` вставляют в сообщение не только числа, но и email, cuid и текст ошибки (`${String(err)}`), и каждое такое значение стало бы отдельной issue, а новая issue — алерт в Telegram. Поэтому fingerprint не задаётся, как не задавался и до 0.17.0: группировка по стеку места вызова, причина — только в заголовке. Условие — стек доходит до вызывающего: `attachStacktrace: true`, синтетическое исключение без кадров логгера, `Error.stackTraceLimit` = 50 (тесты §6).

**Что меняется для потребителей.** Заголовки новых событий — `[tag] message: причина`; у `Error` — тип и сообщение ошибки (`TypeError: boom`), а `[tag] message` лежит в `extra.logger`. Группировка прежняя — по стеку, но у warn/error без `Error` меняется форма события (message со стеком в `threads` вместо исключения `console.<level>`), поэтому первый деплой 0.17.0 разово заводит новые issue по повторяющимся предупреждениям; старые можно закрыть. `LoggerSink.withSourceScope` заменён на `LoggerSink.capture`.

## 10. Поправка 2026-12-01 (2.0.0): трассировка и Sentry Crons сняты

**Что нашли (замер 01.12.2026).** Организация на бесплатном тарифе Sentry, issue разбираются по событиям, в интерфейс Sentry никто не ходит. За 60 дней работы агента к трейсам обращались три раза — все три ответа «Total Spans: 0». За ноябрь Sentry принял 3,38 млн спанов, и ещё 7,2 млн клиент отбросил сам. У ai.pushka.biz и pushka-vpn-admin уже стоял `tracesSampleRate: 0`, но `browserTracingIntegration` всё равно была в бандле: в клиентском entry kp.modmb.com ≈ 80 КБ raw кода трассировки (`browserTracingIntegration`, web-vitals, performance `@sentry/browser-utils`, трассировка ядра). Crons: 30 мониторов в организации, 29 выключены тарифом, единственный активный заглушён, 127 тыс. чек-инов в месяц отвергались.

**Решение (владелец, 01.12.2026).** Issues-first остаётся единственной моделью наблюдаемости: ошибки, console-issue, логгер, replay, tunnel и отчёты о сбоях загрузки работают как были. Убрано:

- на клиенте и сервере любая трассировка: `tracesSampleRate`, `tracesSampler`, `browserTracingIntegration`, `ignoreSpans` и опция модуля `tracePropagationTargets`. В серверном `Sentry.init` пустой `tracePropagationTargets` остаётся как запрет: без спанов Sentry всё равно метит исходящие запросы заголовками `sentry-trace` и `baggage`;
- серверные DB- и queue-спаны: `instrumentPostgresJs`; спаны, `continueTrace` и поля `_sentry*` в данных задач у `sentry-queue.ts`; `instrumentQueueProducer` (без спанов и trace-заголовков он ничего не делает). `withSentryConsumer` остался: упавшая задача по-прежнему уходит в Sentry через `captureException`, а событие несёт тег `queue.name` и контекст `job` (`id`, `name`, `attemptsMade`; без данных задачи) — без спанов только они показывают, какая очередь упала;
- Sentry Crons: `withCronMonitor`, `meta.cron` и `withMonitor` в `defineSentryTask` (остались логгер `task:<name>` и перехват ошибки задачи);
- опции, которые существовали только ради спанов: `queueTracesSampleRate`, `ignoredRoutes` (серверный сэмплер) и `cachePrefix` (`Sentry.redisIntegration`).

**Последствия для событий.** `contexts.trace` события внутри OTel-спана ядра (`OtelEventTrace`) — как раньше. Вне спана это trace запроса без спанов: `span_id` случайный, `trace_id` — браузера при входящем `sentry-trace`, иначе новый (браузер заголовок больше не шлёт).

**Состав сборки.** Клиентский бандл без `browserTracingIntegration`, web-vitals и performance-кода `@sentry/browser-utils` (при `replay: true` последний остаётся в ленивом чанке replay: его использует сам `@sentry/replay`). Сервер без performance-интеграций Bun-SDK: на серверной фикстуре замера 24 интеграции вместо 56. Гарды: `test/e2e/client-no-tracing-bundle.test.ts`, `test/unit/server-postgres-js.test.ts`, `test/unit/server-sentry-traffic.test.ts`, `test/unit/server-init-options.test.ts`.

Миграция потребителя — раздел «Версия 2.0: без трассировки и Sentry Crons» в README.
