import { type ReportEvent } from './sentry-report.js';
interface NitroErrorContext {
    event?: ReportEvent;
}
export interface CaptureNitroErrorOptions {
    filter?: (error: unknown) => boolean;
    enricher?: (error: unknown, event?: unknown) => {
        extra?: Record<string, unknown>;
        tags?: Record<string, string>;
    };
}
export declare function captureNitroError(error: unknown, context: NitroErrorContext, options?: CaptureNitroErrorOptions): void;
export {};
