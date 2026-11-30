interface NitroErrorLike {
    cause?: unknown;
    data?: unknown;
    message?: string;
    statusCode?: number;
}
export interface SentryReport {
    extra: Record<string, unknown>;
    tags: Record<string, string>;
}
export interface ReportEvent {
    req?: {
        url?: string;
        method?: string;
        headers?: Headers;
    };
    url?: URL;
}
export declare function buildSentryReport(error: NitroErrorLike, event?: ReportEvent): SentryReport;
export {};
