import * as Sentry from "@sentry/bun";
import { consoleSandbox } from "@sentry/core";
import {
  buildLoggerReport,
  sendLoggerReport
} from "./logger-report.js";
export function createLoggerWithSink(tag, sink) {
  function problem(level, message, args, origin) {
    if (sink.isProduction) {
      sink.capture(buildLoggerReport(level, tag, message, args, origin));
    }
    sink.output(level, tag, message, args);
  }
  function warn(message, ...args) {
    problem("warn", message, args, warn);
  }
  function error(message, ...args) {
    problem("error", message, args, error);
  }
  return {
    debug(message, ...args) {
      if (sink.isProduction) {
        return;
      }
      sink.output("debug", tag, message, args);
    },
    info(message, ...args) {
      sink.output("info", tag, message, args);
      if (sink.isProduction) {
        sink.addBreadcrumb({ category: tag, message, level: "info", data: args.length > 0 ? { args } : void 0 });
      }
    },
    warn,
    error
  };
}
function write(level, tag, message, args) {
  const dispatch = { error: console.error, warn: console.warn, info: console.info, debug: console.debug };
  dispatch[level](`[${tag}]`, message, ...args);
}
const defaultSink = {
  isProduction: process.env.NODE_ENV === "production",
  output(level, tag, message, args) {
    if (level === "warn" || level === "error") {
      consoleSandbox(() => {
        write(level, tag, message, args);
      });
      return;
    }
    write(level, tag, message, args);
  },
  capture(report) {
    sendLoggerReport(Sentry, report);
  },
  addBreadcrumb(breadcrumb) {
    Sentry.addBreadcrumb(breadcrumb);
  }
};
const loggerCache = /* @__PURE__ */ new Map();
export function createLogger(tag) {
  const cached = loggerCache.get(tag);
  if (cached) {
    return cached;
  }
  const logger = createLoggerWithSink(tag, defaultSink);
  loggerCache.set(tag, logger);
  return logger;
}
