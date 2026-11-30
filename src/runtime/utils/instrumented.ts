/*
 * Метка «серверный Sentry.init модуля выполнен» и проверка, что он выполнился.
 *
 * Init (instrument.server.ts) попадает в сервер вторым входом сборки Nitro: первым импортом `index.mjs` стоит
 * `./instrument.server.mjs` (src/server-build.ts). Если init подключить не удалось — сборщик не вызвал нужные хуки или
 * однофайловая сборка/сборщик без второго входа получили init как polyfill Nitro, а свой `nitro.entry` не импортирует
 * `#nitro/virtual/polyfills`, — сервер поднимется без Sentry, и ни одно событие не уйдёт, без единого сообщения. Метку
 * ставит сам init, а плагин capture-errors при старте Nitro сверяет её с обещанием сборки (`instrumentInjected` в
 * `#nuxt-sentry/config`) и падает с понятным текстом, а не молча теряет все серверные события.
 *
 * Метка живёт на globalThis под Symbol.for: init — отдельный бандл (instrument.server.mjs), и общего модуля с плагином у него
 * нет, а globalThis один на процесс.
 */

const MARKER = Symbol.for('@mttzzz/nuxt-sentry:server-instrumented')

interface MarkerCarrier {
  [MARKER]?: true
}

/* Тип globalThis не знает нашего ключа: Symbol.for-ключ принадлежит только этому файлу. */
const carrier = globalThis as MarkerCarrier

export function markServerInstrumented(): void {
  carrier[MARKER] = true
}

export function isServerInstrumented(): boolean {
  return carrier[MARKER] === true
}

export interface InstrumentCheck {
  /* Сборка вшила init в сервер (production-сборка основного сервера, не dev и не prerender-воркер). */
  injected: boolean
  /* Код выполняется в prerender-воркере Nitro: его бандл собирается отдельно и init не получает. */
  prerender: boolean
  /* Init модуля выполнился (метка) или Sentry поднят чем-то ещё — своим preload'ом приложения. */
  initialized: boolean
}

export const MISSING_INSTRUMENT_MESSAGE =
  '[nuxt-sentry] серверный Sentry.init не выполнился до кода приложения: сборка обещала его, а сервер поднялся без него. ' +
  'Проверьте, что первый импорт `.output/server/index.mjs` — `./instrument.server.mjs`. При однофайловой сборке ' +
  '(`nitro.inlineDynamicImports`) и у сборщиков без второго входа (rspack) init идёт polyfill-модулем Nitro: свой `nitro.entry` ' +
  'тогда обязан начинаться с `import "#nitro/virtual/polyfills"` (так начинается каждый entry Nitro: node-server, bun и другие).'

/* Бросает, когда сборка обещала init, а он не выполнился: сервер без Sentry не должен подняться молча. */
export function assertServerInstrumented(check: InstrumentCheck): void {
  if (check.injected && !check.prerender && !check.initialized) {
    throw new Error(MISSING_INSTRUMENT_MESSAGE)
  }
}
