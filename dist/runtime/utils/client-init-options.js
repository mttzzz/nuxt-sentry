import * as Sentry from "@sentry/vue";
import { DATA_COLLECTION } from "./data-collection.js";
export function buildClientSentryOptions(input) {
  return {
    app: input.app,
    dsn: input.dsn,
    release: input.release,
    tunnel: input.tunnel,
    enabled: input.enabled,
    replaysSessionSampleRate: input.replaysSessionSampleRate,
    replaysOnErrorSampleRate: input.replaysOnErrorSampleRate,
    dataCollection: DATA_COLLECTION,
    attachStacktrace: true,
    normalizeDepth: 8,
    maxValueLength: 2e3,
    ignoreErrors: input.ignoreErrors,
    beforeSend: input.beforeSend,
    enhanceFetchErrorMessages: "report-only",
    debug: false,
    integrations: [
      Sentry.vueIntegration({ app: input.app, attachErrorHandler: false }),
      Sentry.captureConsoleIntegration({ levels: ["warn", "error"] }),
      Sentry.browserSessionIntegration({ lifecycle: "route" })
    ]
  };
}
