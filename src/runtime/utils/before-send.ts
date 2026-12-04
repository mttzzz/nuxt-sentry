import type { Event, EventHint, StackFrame } from '@sentry/core'

import { isChunkReloadBlockedEvent } from './chunk-reload-report'
import { isUnhandledHandlerError } from './handler-error'

const EXTENSION_PROTOCOL = /^(?:chrome|moz|safari(?:-web)?)-extension:\/\//u

/* Хвост URL с query/hash: WebKit кладёт в filename полный URL документа вместе с query. */
const URL_SEARCH_OR_HASH = /[?#].*$/su

/* URL без query и hash: в таком виде сравниваются адреса документа и filename кадра. */
export function withoutSearchOrHash(url: string): string {
  return url.replace(URL_SEARCH_OR_HASH, '')
}

const NO_DOCUMENT_URLS: ReadonlySet<string> = new Set()

/*
 * Фрейм «не наш»: анонимный (<anonymous>/пусто), из браузерного расширения, движковый или из
 * инжекта браузера. Наш клиентский код живёт только в бандлах (/_nuxt/*.js), inline-скрипты
 * документа отрабатывают до Sentry.init. Инжект Chrome iOS (WKWebView: перевод страницы,
 * автозаполнение) от версии к версии выглядит по-разному:
 *   - Chrome iOS 153 и 158 приписывают ошибки своих скриптов URL документа, и стек выглядит
 *     как inline-код страницы (AI-PUSHKA-BIZ-6D: строки 195/486 при 95-строчном SSR-HTML);
 *     URL берётся на момент исполнения скрипта, а переход SPA (pushState) адрес документа меняет:
 *     в AI-PUSHKA-BIZ-A4 скрипт перевода исполнился на /threads/<id>, а `Error: Na` пришла уже
 *     с /media-generator, с кадрами на прежнем адресе (строки 202/203/518, столбцы 221–420 —
 *     длиннее строк нашего HTML). Поэтому кадр сверяется и с текущим адресом, и со всеми
 *     прежними адресами документа;
 *   - у Chrome iOS 147 источник скрипта — строка 'undefined' (её отдаёт window.onerror).
 *     Строки `fn@undefined:201:363` стек-парсер SDK отбрасывает: от стека остаются движковые
 *     `Promise@[native code]` (AI-PUSHKA-BIZ-7M), а onerror-событие получает синтетический
 *     кадр с filename 'undefined' (AI-PUSHKA-BIZ-7P).
 * `[native code]` сам по себе ничей: событие остаётся, если рядом есть кадр бандла.
 * `currentUrl` — event.request.url (URL страницы на клиенте, URL запроса на сервере — там
 * фреймы файловые и с ним не совпадают); `documentUrls` — прежние адреса документа, их ведёт
 * клиентский плагин (на сервере набор пуст).
 */
function isNoiseFrame(
  filename: string | undefined,
  currentUrl: string | undefined,
  documentUrls: ReadonlySet<string>,
): boolean {
  if (
    filename === undefined ||
    filename === '' ||
    filename === '<anonymous>' ||
    filename === 'undefined' ||
    filename === '[native code]' ||
    EXTENSION_PROTOCOL.test(filename)
  ) {
    return true
  }
  const url = withoutSearchOrHash(filename)
  return url === currentUrl || documentUrls.has(url)
}

/*
 * Исключения инжекта без единого кадра: стек целиком из скрипта без URL, парсеру SDK в нём
 * зацепиться не за что, и судить по стеку нельзя — остаётся точная сигнатура `type: value`.
 * `Error: La` — тот же инжект Chrome iOS, что в AI-PUSHKA-BIZ-6D, где кадры на URL документа
 * его и выдали; без кадров — AI-PUSHKA-BIZ-7N (Chrome iOS 147).
 */
const STACKLESS_INJECTED_ERRORS: Record<string, true> = { 'Error: La': true }

/*
 * Под catch-all (captureConsoleIntegration) message-based `ignoreErrors` НЕ ловит шум
 * с нормальным сообщением, но мусорным стеком: браузерное расширение рекурсивно патчит
 * глобал (напр. Object.getOwnPropertyDescriptor) → RangeError со стеком из одних анонимных
 * фреймов (issue KP-MODMB-COM-M). Дропаем event, если ВЕСЬ стек — не наши фреймы.
 * Исключение без кадров — только по точной сигнатуре инжекта; обычный лог/сообщение не трогаем.
 */
export function isNoiseEvent(event: Event, documentUrls: ReadonlySet<string> = NO_DOCUMENT_URLS): boolean {
  const values = event.exception?.values ?? []
  const frames = values.flatMap((value) => value.stacktrace?.frames ?? [])
  if (frames.length === 0) {
    return (
      values.length > 0 && values.every((value) => STACKLESS_INJECTED_ERRORS[`${value.type}: ${value.value}`] === true)
    )
  }
  const requestUrl = event.request?.url
  const currentUrl = requestUrl === undefined ? undefined : withoutSearchOrHash(requestUrl)
  return frames.every((frame) => isNoiseFrame(frame.filename, currentUrl, documentUrls))
}

const CONSOLE_MECHANISM = 'auto.core.capture_console'

/* Событие captureConsoleIntegration: logger 'console' или console-mechanism у исключения. */
function isConsoleEvent(event: Event): boolean {
  return (
    event.logger === 'console' ||
    event.exception?.values?.some((value) => value.mechanism?.type === CONSOLE_MECHANISM) === true
  )
}

/*
 * Консольное эхо необработанной ошибки обработчика. h3 v2 на `unhandled`-ошибке сам печатает её (`console.error(error)`
 * в prepareResponse), и captureConsoleIntegration заводит из этой строки событие: `HTTPError` сверху, исходная ошибка в
 * `cause`. Ту же ошибку, но с тегами и цепочкой без обёртки, уже отправил хук `error` Nitro (plugin-capture-errors).
 * Dedupe SDK два события не склеивает (цепочки [Error, HTTPError] и [Error] разные), и каждая 5xx приходила бы двумя
 * issue. Строка в лог пода остаётся (`silent` у h3 не включаем). Остальные console.error — как раньше: фильтр смотрит на
 * исходную ошибку в hint, а не на текст.
 */
export function isHandlerErrorConsoleEcho(event: Event, hint?: EventHint): boolean {
  return isConsoleEvent(event) && isUnhandledHandlerError(hint?.originalException)
}

/*
 * Функции, которые никогда не бывают прикладным crash-location'ом:
 *   — обвязка console: sink логгера до 0.17.0 (console.* внутри output(), обёрнутого withSourceScope() из
 *     warn()/error()/info()/debug()) и прикладные обёртки над console с теми же именами (easy2: better-auth-logger —
 *     sink.withSourceScope + output). Логгер модуля с 0.17.0 console-события не создаёт (utils/logger-report.ts),
 *     имена остаются ради чужих обёрток;
 *   — безымянные фреймы: arrow-callback внутри Sentry.withScope, обёртки рантайма.
 */
const NON_APP_FRAME_FUNCTIONS: Record<string, true> = {
  output: true,
  withSourceScope: true,
  warn: true,
  error: true,
  info: true,
  debug: true,
  '': true,
  '<anonymous>': true,
  '?': true,
}

/* Метод логгера — нижний кадр обвязки: следующий за ним кадр — вызывающий по построению,
 * каким бы ни было его имя. */
const LOGGER_METHODS: Record<string, true> = { warn: true, error: true, info: true, debug: true }

function demoteSinkFrames(frames: StackFrame[] | undefined): void {
  if (!frames) {
    return
  }
  /* Порядок frames — от старых к новым, ПОСЛЕДНИЙ фрейм верхний. Гасим in_app сверху вниз,
   * пока не встретим прикладной фрейм: он и станет crash-location. */
  for (let i = frames.length - 1; i >= 0; i--) {
    const frame = frames[i]
    if (!frame) {
      return
    }
    /* Уже погашенный in_app — фрейм рантайма (run из node:async_hooks сидит между
     * withSourceScope и warn): проходим сквозь него, прикладным его не считаем. */
    if (frame.in_app !== false && NON_APP_FRAME_FUNCTIONS[frame.function ?? ''] !== true) {
      return
    }
    frame.in_app = false
    /* Прошли warn()/error() логгера — ниже вызывающий. Он часто анонимный
     * (.catch((err) => logger.error(…))), и общий список имён погасил бы и его: событие
     * оставалось бы без единого прикладного кадра, а все такие места приложения слипались бы
     * в один issue по одинаковому стеку обвязки (ai.pushka.biz AI-PUSHKA-BIZ-5J). */
    if (LOGGER_METHODS[frame.function ?? ''] === true) {
      return
    }
  }
}

/*
 * Почему ВСЕ console-issue назывались «output».
 * captureConsoleIntegration для аргументов без Error зовёт captureMessage(msg, level,
 * { syntheticException }) → в event попадает exception.values[0] БЕЗ поля `type`: только
 * value + синтетический stacktrace и mechanism.type = auto.core.capture_console. Сервер
 * Sentry (eventtypes/error.py, get_title) при отсутствии metadata.type подставляет
 * metadata.function — имя функции crash-location, а crash-location = верхний in_app-фрейм.
 * Стек снят ВНУТРИ обвязки над console — до 0.17.0 это sink логгера, поэтому верхний фрейм всегда `output`
 * (utils/logger.ts) — и заголовок был одинаковым во всех проектах org'а. Сейчас так выглядят чужие обёртки.
 *
 * Правим три вещи: (1) exception.type = console.<level>; (2) снимаем mechanism.synthetic —
 * captureMessage с syntheticException ставит его, а сервер (eventtypes/error.py, get_metadata)
 * для synthetic-исключений НЕ кладёт type в metadata: заголовок оставался именем функции
 * crash-location, а value не участвовал в группировке. Без флага заголовок —
 * `console.warn: [tag] сообщение`; (3) гасим in_app у фреймов sink'а → culprit и
 * metadata.function указывают на реального вызывающего, а не на sink.
 *
 * Стек синтетического исключения обязан доставать до вызывающего: Bun и V8 режут его на 10
 * кадрах, а обвязка captureConsole + logger занимает 10 ровно (ai.pushka.biz, @sentry/core
 * внешним пакетом) — все logger.error приложения приходили с одинаковым стеком из одной
 * обвязки и слипались в один issue (AI-PUSHKA-BIZ-5J). Лимит поднимает instrument.server.ts /
 * plugin.client.ts (Error.stackTraceLimit) ДО Sentry.init.
 *
 * ВНИМАНИЕ: `type`, `synthetic` и `in_app` участвуют в группировке, поэтому деплой даёт
 * ОДНОРАЗОВУЮ перегруппировку: существующие console-issue перестанут получать события,
 * вместо них заведутся новые с читаемыми заголовками. Старые нужно просто закрыть.
 *
 * Typed exception (в args был настоящий Error → captureException) не трогаем вообще: у него
 * есть свой `type` и честный стек без фреймов sink'а.
 *
 * Мутирует event и возвращает его же; generic — чтобы в beforeSend сохранялся ErrorEvent.
 */
export function normalizeConsoleEvent<T extends Event>(event: T): T {
  if (!isConsoleEvent(event)) {
    return event
  }

  /* Имя console-метода ≠ Sentry-level: level 'warning' → console.warn, не console.warning. */
  const level = event.level ?? 'log'
  const type = level === 'warning' ? 'console.warn' : `console.${level}`

  for (const value of event.exception?.values ?? []) {
    if (value.type) {
      continue
    }
    value.type = type
    if (value.mechanism?.synthetic) {
      value.mechanism.synthetic = false
    }
    demoteSinkFrames(value.stacktrace?.frames)
  }

  return event
}

/*
 * Прямой Sentry.captureMessage под attachStacktrace: true идёт тем же путём, что console-события
 * (core eventFromMessage): текст — в event.message, стек вызова — в exception.values[0] БЕЗ type и
 * с mechanism.synthetic (mechanism.type = generic). Сервер для synthetic-исключения не кладёт type
 * в metadata, и заголовок issue — имя функции crash-location, а не сообщение: «announceFeedback»
 * вместо «Обратная связь от …» (ai.pushka.biz AI-PUSHKA-BIZ-5Q). У произвольного сообщения нет
 * типа, которым можно озаглавить exception (у console это console.<level>), поэтому стек переезжает
 * в threads — как делает attach_stacktrace в sentry-python: событие становится message-событием
 * (relay: нет exception → тип default, заголовок — первая строка сообщения), стек виден в issue,
 * группировка — по стеку единственного current-потока (grouping threads:v1; synthetic и раньше
 * исключал type/value) либо по fingerprint вызывающего.
 *
 * Только точная форма eventFromMessage: одно typeless synthetic-исключение при заполненном
 * message/logentry. Console-события (normalizeConsoleEvent) и настоящие исключения не трогаем.
 * Мутирует event и возвращает его же.
 */
export function normalizeMessageEvent<T extends Event>(event: T): T {
  const values = event.exception?.values
  if (values?.length !== 1 || isConsoleEvent(event) || (event.message === undefined && event.logentry === undefined)) {
    return event
  }
  const [value] = values
  if (value === undefined || value.type !== undefined || value.mechanism?.synthetic !== true) {
    return event
  }

  if (value.stacktrace?.frames?.length) {
    event.threads = { values: [{ stacktrace: value.stacktrace, crashed: false, current: true }] }
  }
  delete event.exception
  return event
}

/*
 * Композитный beforeSend клиентского Sentry.init: шум расширений/инжектов → нормализация console- и
 * message-событий → stale-deploy-guard. Guard (`staleChunkFilter`) дропает событие, если в последние 5 с
 * в breadcrumbs был console.error про stale-chunk — а отчёт «чанк не загрузился, перезагрузки не будет»
 * (chunk-reload-report.ts) как раз следует за таким console.error. Поэтому событие с тегом chunk.reason
 * мимо staleChunkFilter: guard сам решил, что перезагрузки не будет, и дропать тут нечего.
 * `documentUrls` — живой набор адресов, которые носил документ (без query/hash): плагин пополняет его
 * на каждом переходе, фильтр читает на каждом событии.
 */
export function createClientBeforeSend(
  staleChunkFilter: <T extends Event>(event: T) => T | null,
  documentUrls: ReadonlySet<string>,
) {
  return <T extends Event>(event: T): T | null => {
    if (isNoiseEvent(event, documentUrls)) {
      return null
    }
    const normalized = normalizeMessageEvent(normalizeConsoleEvent(event))
    return isChunkReloadBlockedEvent(normalized) ? normalized : staleChunkFilter(normalized)
  }
}
