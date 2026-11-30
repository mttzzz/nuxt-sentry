import * as Sentry from "@sentry/bun";
import * as buildConfig from "#nuxt-sentry/config";
import { markServerInstrumented } from "./utils/instrumented.js";
import { shouldEnableServerSentry } from "./utils/sentry-enabled.js";
import { buildServerSentryOptions } from "./utils/server-init-options.js";
const config = buildConfig;
function readEnvVolatile(key) {
  return globalThis.process?.env?.[key];
}
Error.stackTraceLimit = 50;
Sentry.init(
  buildServerSentryOptions({
    dsn: config.dsn,
    release: config.release,
    enabled: shouldEnableServerSentry({
      nodeEnv: readEnvVolatile("NODE_ENV"),
      sentryDisabled: readEnvVolatile("SENTRY_DISABLED")
    }),
    cachePrefix: config.cachePrefix,
    tracesSampleRate: config.tracesSampleRate,
    queueTracesSampleRate: config.queueTracesSampleRate,
    ignoredRoutes: config.ignoredRoutes
  })
);
markServerInstrumented();
