import type * as SentryCore from '@sentry/core';
export interface SentryBreadcrumb {
    category: string;
    message: string;
    level: 'info' | 'warning' | 'error';
    data?: Record<string, unknown>;
}
export type StackOrigin = (...args: never[]) => unknown;
export interface LoggerReport {
    level: 'warning' | 'error';
    tag: string;
    message: string;
    args: unknown[];
    title: string;
    error: Error | undefined;
    syntheticException: Error | undefined;
}
export type ReportingSdk = Pick<typeof SentryCore, 'addBreadcrumb' | 'captureException' | 'getCurrentScope' | 'isEnabled'>;
export declare function loggerTitle(tag: string, message: string, args: readonly unknown[]): string;
export declare function buildLoggerReport(level: 'warn' | 'error', tag: string, message: string, args: unknown[], origin: StackOrigin): LoggerReport;
export declare function sendLoggerReport(sdk: ReportingSdk, report: LoggerReport): void;
