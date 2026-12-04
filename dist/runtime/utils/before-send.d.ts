import type { Event, EventHint } from '@sentry/core';
export declare function withoutSearchOrHash(url: string): string;
export declare function isNoiseEvent(event: Event, documentUrls?: ReadonlySet<string>): boolean;
export declare function isHandlerErrorConsoleEcho(event: Event, hint?: EventHint): boolean;
export declare function normalizeConsoleEvent<T extends Event>(event: T): T;
export declare function normalizeMessageEvent<T extends Event>(event: T): T;
export declare function createClientBeforeSend(staleChunkFilter: <T extends Event>(event: T) => T | null, documentUrls: ReadonlySet<string>): <T extends Event>(event: T) => T | null;
