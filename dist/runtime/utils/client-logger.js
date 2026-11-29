import { consoleSandbox } from "@sentry/core";
import * as Sentry from "@sentry/vue";
import { buildLoggerReport, sendLoggerReport } from "./logger-report.js";
const loggerCache = /* @__PURE__ */ new Map();
export function createLogger(tag) {
  const cached = loggerCache.get(tag);
  if (cached) {
    return cached;
  }
  function emit(level, message, args, origin) {
    sendLoggerReport(Sentry, buildLoggerReport(level, tag, message, args, origin));
    consoleSandbox(() => {
      if (level === "error") {
        console.error(`[${tag}]`, message, ...args);
      } else {
        console.warn(`[${tag}]`, message, ...args);
      }
    });
  }
  function warn(message, ...args) {
    emit("warn", message, args, warn);
  }
  function error(message, ...args) {
    emit("error", message, args, error);
  }
  const logger = { warn, error };
  loggerCache.set(tag, logger);
  return logger;
}
