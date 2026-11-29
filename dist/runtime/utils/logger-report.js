import { clip } from "./clip.js";
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;
const UUID_MASK = "<uuid>";
const WHITESPACE = /\s+/gu;
const LINE_BREAK = /\r?\n/u;
const CAUSE_MAX_LENGTH = 120;
function isPlainObject(value) {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function messageOf(value) {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "object" && value !== null) {
    const { message } = value;
    return typeof message === "string" ? message : void 0;
  }
  return void 0;
}
function firstError(args) {
  try {
    return args.find((arg) => arg instanceof Error);
  } catch {
    return void 0;
  }
}
function rawCause(error, args) {
  if (error !== void 0) {
    return error.message;
  }
  try {
    const holder = args.find((arg) => isPlainObject(arg));
    return isPlainObject(holder) ? messageOf(holder.error) : void 0;
  } catch {
    return void 0;
  }
}
function causeLine(error, args) {
  const [first = ""] = (rawCause(error, args) ?? "").trim().split(LINE_BREAK, 1);
  const line = first.replaceAll(UUID, UUID_MASK).replaceAll(WHITESPACE, " ").trim();
  if (line === "") {
    return void 0;
  }
  return line.length > CAUSE_MAX_LENGTH ? `${clip(line, CAUSE_MAX_LENGTH - 1)}\u2026` : line;
}
export function loggerTitle(tag, message, args) {
  const cause = causeLine(firstError(args), args);
  return cause === void 0 ? `[${tag}] ${message}` : `[${tag}] ${message}: ${cause}`;
}
function stackFrom(origin) {
  const error = new Error("logger call site");
  const { captureStackTrace } = Error;
  captureStackTrace?.call(Error, error, origin);
  return error;
}
export function buildLoggerReport(level, tag, message, args, origin) {
  const error = firstError(args);
  return {
    level: level === "warn" ? "warning" : "error",
    tag,
    message,
    args,
    title: loggerTitle(tag, message, args),
    error,
    syntheticException: error === void 0 ? stackFrom(origin) : void 0
  };
}
function consoleBreadcrumb(report) {
  return {
    category: "console",
    message: report.title,
    level: report.level,
    data: { arguments: [`[${report.tag}]`, report.message, ...report.args], logger: "console" }
  };
}
export function sendLoggerReport(sdk, report) {
  if (!sdk.isEnabled()) {
    return;
  }
  sdk.addBreadcrumb(consoleBreadcrumb(report));
  const { level, tag, message, args } = report;
  if (report.error !== void 0) {
    sdk.captureException(report.error, { level, tags: { source: tag }, extra: { logger: `[${tag}] ${message}`, args } });
    return;
  }
  sdk.getCurrentScope().captureMessage(report.title, level, {
    syntheticException: report.syntheticException,
    captureContext: { level, tags: { source: tag }, extra: { message, args } }
  });
}
