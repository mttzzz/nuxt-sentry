/*
 * Необработанная ошибка обработчика в том виде, в каком её оставляет h3 v2: неожиданное исключение оборачивается в
 * `HTTPError { unhandled: true, cause: <исходная ошибка> }` (h3, prepareResponse), и h3 сам печатает её в консоль.
 *
 * Метку читают два места: хук `error` Nitro (capture-nitro-error.ts — отправляет исходную ошибку из `cause`) и серверный
 * beforeSend (before-send.ts — снимает консольное эхо той же ошибки, чтобы одна 5xx не давала два события).
 */
export interface UnhandledHandlerError {
  unhandled: true
  cause?: unknown
}

export function isUnhandledHandlerError(error: unknown): error is UnhandledHandlerError {
  return typeof error === 'object' && error !== null && 'unhandled' in error && error.unhandled === true
}
