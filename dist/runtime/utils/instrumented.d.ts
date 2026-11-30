export declare function markServerInstrumented(): void;
export declare function isServerInstrumented(): boolean;
export interface InstrumentCheck {
    injected: boolean;
    prerender: boolean;
    initialized: boolean;
}
export declare const MISSING_INSTRUMENT_MESSAGE: string;
export declare function assertServerInstrumented(check: InstrumentCheck): void;
