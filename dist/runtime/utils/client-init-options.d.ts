import * as Sentry from '@sentry/vue';
type ClientInitOptions = NonNullable<Parameters<typeof Sentry.init>[0]>;
export interface ClientInitInput {
    app: ClientInitOptions['app'];
    dsn: string;
    release: string | undefined;
    tunnel: string;
    enabled: boolean;
    replaysSessionSampleRate: number;
    replaysOnErrorSampleRate: number;
    ignoreErrors: (string | RegExp)[];
    beforeSend: ClientInitOptions['beforeSend'];
}
export declare function buildClientSentryOptions(input: ClientInitInput): ClientInitOptions;
export {};
