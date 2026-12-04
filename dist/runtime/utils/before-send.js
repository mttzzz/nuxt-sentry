import { isChunkReloadBlockedEvent } from "./chunk-reload-report.js";
import { isUnhandledHandlerError } from "./handler-error.js";
const EXTENSION_PROTOCOL = /^(?:chrome|moz|safari(?:-web)?)-extension:\/\//u;
const URL_SEARCH_OR_HASH = /[?#].*$/su;
export function withoutSearchOrHash(url) {
  return url.replace(URL_SEARCH_OR_HASH, "");
}
const NO_DOCUMENT_URLS = /* @__PURE__ */ new Set();
function isNoiseFrame(filename, currentUrl, documentUrls) {
  if (filename === void 0 || filename === "" || filename === "<anonymous>" || filename === "undefined" || filename === "[native code]" || EXTENSION_PROTOCOL.test(filename)) {
    return true;
  }
  const url = withoutSearchOrHash(filename);
  return url === currentUrl || documentUrls.has(url);
}
const STACKLESS_INJECTED_ERRORS = { "Error: La": true };
export function isNoiseEvent(event, documentUrls = NO_DOCUMENT_URLS) {
  const values = event.exception?.values ?? [];
  const frames = values.flatMap((value) => value.stacktrace?.frames ?? []);
  if (frames.length === 0) {
    return values.length > 0 && values.every((value) => STACKLESS_INJECTED_ERRORS[`${value.type}: ${value.value}`] === true);
  }
  const requestUrl = event.request?.url;
  const currentUrl = requestUrl === void 0 ? void 0 : withoutSearchOrHash(requestUrl);
  return frames.every((frame) => isNoiseFrame(frame.filename, currentUrl, documentUrls));
}
const CONSOLE_MECHANISM = "auto.core.capture_console";
function isConsoleEvent(event) {
  return event.logger === "console" || event.exception?.values?.some((value) => value.mechanism?.type === CONSOLE_MECHANISM) === true;
}
export function isHandlerErrorConsoleEcho(event, hint) {
  return isConsoleEvent(event) && isUnhandledHandlerError(hint?.originalException);
}
const NON_APP_FRAME_FUNCTIONS = {
  output: true,
  withSourceScope: true,
  warn: true,
  error: true,
  info: true,
  debug: true,
  "": true,
  "<anonymous>": true,
  "?": true
};
const LOGGER_METHODS = { warn: true, error: true, info: true, debug: true };
function demoteSinkFrames(frames) {
  if (!frames) {
    return;
  }
  for (let i = frames.length - 1; i >= 0; i--) {
    const frame = frames[i];
    if (!frame) {
      return;
    }
    if (frame.in_app !== false && NON_APP_FRAME_FUNCTIONS[frame.function ?? ""] !== true) {
      return;
    }
    frame.in_app = false;
    if (LOGGER_METHODS[frame.function ?? ""] === true) {
      return;
    }
  }
}
export function normalizeConsoleEvent(event) {
  if (!isConsoleEvent(event)) {
    return event;
  }
  const level = event.level ?? "log";
  const type = level === "warning" ? "console.warn" : `console.${level}`;
  for (const value of event.exception?.values ?? []) {
    if (value.type) {
      continue;
    }
    value.type = type;
    if (value.mechanism?.synthetic) {
      value.mechanism.synthetic = false;
    }
    demoteSinkFrames(value.stacktrace?.frames);
  }
  return event;
}
export function normalizeMessageEvent(event) {
  const values = event.exception?.values;
  if (values?.length !== 1 || isConsoleEvent(event) || event.message === void 0 && event.logentry === void 0) {
    return event;
  }
  const [value] = values;
  if (value === void 0 || value.type !== void 0 || value.mechanism?.synthetic !== true) {
    return event;
  }
  if (value.stacktrace?.frames?.length) {
    event.threads = { values: [{ stacktrace: value.stacktrace, crashed: false, current: true }] };
  }
  delete event.exception;
  return event;
}
export function createClientBeforeSend(staleChunkFilter, documentUrls) {
  return (event) => {
    if (isNoiseEvent(event, documentUrls)) {
      return null;
    }
    const normalized = normalizeMessageEvent(normalizeConsoleEvent(event));
    return isChunkReloadBlockedEvent(normalized) ? normalized : staleChunkFilter(normalized);
  };
}
