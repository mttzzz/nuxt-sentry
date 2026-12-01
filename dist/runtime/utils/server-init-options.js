import * as Sentry from "@sentry/bun";
import { isHandlerErrorConsoleEcho, isNoiseEvent, normalizeConsoleEvent, normalizeMessageEvent } from "./before-send.js";
import { DATA_COLLECTION } from "./data-collection.js";
import { otelEventTraceIntegration } from "./otel-event-trace.js";
const DROPPED_DEFAULT_INTEGRATIONS = { Fetch: true, Dedupe: true, NodeSystemError: true };
export function buildServerIntegrations(defaults) {
  return [
    ...defaults.filter(({ name }) => !Object.hasOwn(DROPPED_DEFAULT_INTEGRATIONS, name)),
    /* Явный экземпляр с настройками, а не дефолт: Bun.serve ядра (публичный и внутренний порт). */
    Sentry.bunServerIntegration({ maxRequestBodySize: "none", sessions: false }),
    /* Серверы на node:http внутри процесса (Bun не публикует http.server.request.start). */
    Sentry.bunHttpServerIntegration({ maxRequestBodySize: "none", sessions: false }),
    /* Issues-first: серверный console.warn/error → Issue (через createLogger или сырой). */
    Sentry.captureConsoleIntegration({ levels: ["warn", "error"] }),
    /* Событие внутри активного OTel-спана — с его trace_id/span_id (на 11 их перекрывал спан самого Sentry). */
    otelEventTraceIntegration()
  ];
}
function serverBeforeSend(event, hint) {
  if (isNoiseEvent(event) || isHandlerErrorConsoleEcho(event, hint)) {
    return null;
  }
  return normalizeMessageEvent(normalizeConsoleEvent(event));
}
export function buildServerSentryOptions(input) {
  return {
    dsn: input.dsn,
    release: input.release,
    enabled: input.enabled,
    integrations: buildServerIntegrations,
    /* Заголовки sentry-trace/baggage во внешние запросы не уходят: адреса не получают trace-контекст (см. шапку). */
    tracePropagationTargets: [],
    dataCollection: DATA_COLLECTION,
    attachStacktrace: true,
    normalizeDepth: 8,
    enableRuntimeChannelInjection: false,
    beforeSend: serverBeforeSend,
    debug: false
  };
}
