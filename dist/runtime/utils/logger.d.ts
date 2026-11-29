import { type LoggerReport, type SentryBreadcrumb } from './logger-report.js';
export type { LoggerReport, SentryBreadcrumb } from './logger-report.js';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export interface Logger {
    debug: (message: string, ...args: unknown[]) => void;
    info: (message: string, ...args: unknown[]) => void;
    warn: (message: string, ...args: unknown[]) => void;
    error: (message: string, ...args: unknown[]) => void;
}
export interface LoggerSink {
    isProduction: boolean;
    output: (level: LogLevel, tag: string, message: string, args: unknown[]) => void;
    capture: (report: LoggerReport) => void;
    addBreadcrumb: (breadcrumb: SentryBreadcrumb) => void;
}
export declare function createLoggerWithSink(tag: string, sink: LoggerSink): Logger;
export declare function createLogger(tag: string): Logger;
