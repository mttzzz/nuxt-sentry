export function isUnhandledHandlerError(error) {
  return typeof error === "object" && error !== null && "unhandled" in error && error.unhandled === true;
}
