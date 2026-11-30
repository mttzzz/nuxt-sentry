export interface UnhandledHandlerError {
    unhandled: true;
    cause?: unknown;
}
export declare function isUnhandledHandlerError(error: unknown): error is UnhandledHandlerError;
