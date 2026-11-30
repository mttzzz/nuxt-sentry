import * as Sentry from "@sentry/bun";
import { buildSentryReport } from "./sentry-report.js";
function getStatusCode(error) {
  if (typeof error !== "object" || error === null) {
    return void 0;
  }
  if ("status" in error && typeof error.status === "number") {
    return error.status;
  }
  if ("statusCode" in error && typeof error.statusCode === "number") {
    return error.statusCode;
  }
  return void 0;
}
function unwrapUnhandled(error) {
  if (typeof error !== "object" || error === null) {
    return error;
  }
  if ("unhandled" in error && error.unhandled === true && "cause" in error && error.cause instanceof Error) {
    return error.cause;
  }
  return error;
}
export function captureNitroError(error, context, options) {
  const statusCode = getStatusCode(error);
  if (statusCode !== void 0 && statusCode >= 400 && statusCode < 500) {
    return;
  }
  const { filter, enricher } = options ?? {};
  if (filter !== void 0 && !filter(error)) {
    return;
  }
  const reported = unwrapUnhandled(error);
  const errorLike = typeof reported === "object" && reported !== null ? reported : {};
  const baseReport = buildSentryReport(errorLike, context.event);
  const enrichment = enricher?.(error, context.event) ?? {};
  const extras = { ...baseReport.extra, ...enrichment.extra };
  const tags = { ...baseReport.tags, ...enrichment.tags };
  const tagKeys = Object.keys(tags);
  Sentry.withScope((scope) => {
    scope.setExtras(extras);
    if (tagKeys.length > 0) {
      scope.setTags(tags);
    }
    Sentry.captureException(reported, {
      mechanism: { handled: false, type: "nitro" }
    });
  });
}
