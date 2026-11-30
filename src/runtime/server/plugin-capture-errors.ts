import * as Sentry from '@sentry/bun'
import type { NitroAppPlugin } from 'nitro/types'

// @ts-expect-error virtual module emitted by module.ts via addTemplate + nitro alias
import { instrumentInjected } from '#nuxt-sentry/config'
/* Virtual modules — emit'ятся в module.ts. Если соответствующая опция не задана,
   pkg экспортит no-op (filter → () => true, enricher → () => ({})). */
// @ts-expect-error virtual module resolved at build time via nitro alias
import errorReportEnricher from '#nuxt-sentry/error-enricher'
// @ts-expect-error virtual module resolved at build time via nitro alias
import errorReportFilter from '#nuxt-sentry/error-filter'

import { captureNitroError } from '../utils/capture-nitro-error'
import { assertServerInstrumented, isServerInstrumented } from '../utils/instrumented'

/*
 * Форвардит unhandled-ошибки nitro request-pipeline в Sentry. Без этого хука
 * `@sentry/bun` ловит только process-level uncaught exceptions, а 500-ки
 * из server/api/* молча падают в `[request error] [unhandled]`-лог.
 *
 * Тип плагина — параметром `NitroAppPlugin`, а не `definePlugin()` из `nitro`: это тождественная функция, и импорт
 * `nitro` в рантайме модуля не нужен.
 */
export default function captureErrorsPlugin(nitroApp: Parameters<NitroAppPlugin>[0]): void {
  /* Плагин создаётся до первого запроса: сервер без init, который сборка обещала, не должен подняться молча. */
  assertServerInstrumented({
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- virtual module typed as any, a boolean literal at runtime
    injected: instrumentInjected,
    /* Prerender-воркер Nitro собирается отдельно, init в него не вшивается (src/module.ts). */
    prerender: (import.meta as { prerender?: boolean }).prerender === true,
    initialized: isServerInstrumented() || Sentry.isInitialized(),
  })

  // oxlint-disable-next-line promise/prefer-await-to-callbacks -- Nitro hook API requires callback, not awaitable
  nitroApp.hooks.hook('error', (error, ctx) => {
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- virtual modules typed as error but safe at runtime
    captureNitroError(error, ctx, { filter: errorReportFilter, enricher: errorReportEnricher })
  })
}
