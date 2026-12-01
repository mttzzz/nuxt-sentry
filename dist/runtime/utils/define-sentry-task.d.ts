import { type Logger } from './logger.js';
export interface SentryTaskMeta {
    name: string;
    description: string;
}
export interface SentryTaskOutcome {
    result: 'success' | 'error';
    message?: string;
    [key: string]: unknown;
}
interface LoggerSurface {
    error: (msg: string, ...args: unknown[]) => void;
}
interface RunBodyArgs<R extends Record<string, unknown>> {
    meta: {
        name: string;
    };
    run: () => Promise<R>;
    logger: LoggerSurface;
}
export declare function runSentryTaskBody<R extends Record<string, unknown>>({ meta, run, logger, }: RunBodyArgs<R>): Promise<SentryTaskOutcome>;
export declare function defineSentryTask<R extends Record<string, unknown>>(opts: {
    meta: SentryTaskMeta;
    run: (ctx: {
        logger: Logger;
    }) => Promise<R>;
}): import("nitro/types").Task<"error" | "success">;
export {};
