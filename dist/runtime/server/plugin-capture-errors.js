import * as Sentry from "@sentry/bun";
import { instrumentInjected } from "#nuxt-sentry/config";
import errorReportEnricher from "#nuxt-sentry/error-enricher";
import errorReportFilter from "#nuxt-sentry/error-filter";
import { captureNitroError } from "../utils/capture-nitro-error.js";
import { assertServerInstrumented, isServerInstrumented } from "../utils/instrumented.js";
export default function captureErrorsPlugin(nitroApp) {
  assertServerInstrumented({
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- virtual module typed as any, a boolean literal at runtime
    injected: instrumentInjected,
    /* Prerender-воркер Nitro собирается отдельно, init в него не вшивается (src/module.ts). */
    prerender: import.meta.prerender === true,
    initialized: isServerInstrumented() || Sentry.isInitialized()
  });
  nitroApp.hooks.hook("error", (error, ctx) => {
    captureNitroError(error, ctx, { filter: errorReportFilter, enricher: errorReportEnricher });
  });
}
