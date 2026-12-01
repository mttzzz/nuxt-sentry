import type { BunOptions } from '@sentry/bun';
import type { Integration } from '@sentry/core';
export interface ServerInitInput {
    dsn: string;
    release: string | undefined;
    enabled: boolean;
}
export declare function buildServerIntegrations(defaults: Integration[]): Integration[];
export type ServerSentryOptions = BunOptions & {
    enableRuntimeChannelInjection: boolean;
};
export declare function buildServerSentryOptions(input: ServerInitInput): ServerSentryOptions;
