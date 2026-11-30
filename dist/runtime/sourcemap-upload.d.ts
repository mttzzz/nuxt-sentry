/**
 * @param {string} path
 * @returns {Promise<UploadManifest>}
 */
export function readManifest(path: string): Promise<UploadManifest>;
/** @returns {Promise<BuildPluginCore>} */
export function loadBuildPluginCore(): Promise<BuildPluginCore>;
/**
 * @param {BuildPluginCore['globFiles']} globFiles
 * @param {string[]} dirs
 * @returns {Promise<string[]>}
 */
export function collectArtifacts(globFiles: BuildPluginCore["globFiles"], dirs: string[]): Promise<string[]>;
/**
 * @param {object} io
 * @param {string[]} io.argv аргументы после имени программы: путь манифеста
 * @param {Record<string, string | undefined>} io.env окружение: SENTRY_AUTH_TOKEN, SENTRY_CLI_NO_TELEMETRY
 * @param {() => Promise<BuildPluginCore>} [io.loadCore]
 * @param {(line: string) => void} [io.log]
 * @param {(line: string) => void} [io.logError]
 * @param {() => number} [io.now]
 * @returns {Promise<number>} код выхода
 */
export function runUpload({ argv, env, loadCore, log, logError, now, }: {
    argv: string[];
    env: Record<string, string | undefined>;
    loadCore?: (() => Promise<BuildPluginCore>) | undefined;
    log?: ((line: string) => void) | undefined;
    logError?: ((line: string) => void) | undefined;
    now?: (() => number) | undefined;
}): Promise<number>;
export const EXIT_UPLOADED: 0;
export const EXIT_FAILED: 1;
export const EXIT_USAGE: 2;
/**
 * @typedef {object} UploadManifest
 * @property {1} version
 * @property {string} org
 * @property {string} project
 * @property {{ name: string, setCommits?: object | false }} [release] те же опции, что при обычной загрузке плагином (имя, setCommits, deploy)
 * @property {string} [url] SENTRY_URL сборки (самохостед Sentry)
 * @property {string[]} dirs абсолютные пути каталогов клиентской сборки
 */
/**
 * @typedef {object} BuildPluginManager
 * @property {() => Promise<void>} createRelease
 * @property {(paths: string[]) => Promise<{ uploaded: boolean, uploadedSourceMapPaths: string[] }>} uploadSourcemaps
 * @property {{ debug: (message: string, ...params: unknown[]) => void }} [logger] логгер менеджера: тот же объект, которым пишут его внутренности
 */
/**
 * @typedef {object} BuildPluginCore
 * @property {(options: object, meta: { buildTool: string, loggerPrefix: string }) => BuildPluginManager} createSentryBuildPluginManager
 * @property {(patterns: string[], options: { root: string }) => Promise<string[]>} globFiles
 */
export class UsageError extends Error {
    /** @param {string} message */
    constructor(message: string);
}
export type UploadManifest = {
    version: 1;
    org: string;
    project: string;
    /**
     * те же опции, что при обычной загрузке плагином (имя, setCommits, deploy)
     */
    release?: {
        name: string;
        setCommits?: object | false;
    } | undefined;
    /**
     * SENTRY_URL сборки (самохостед Sentry)
     */
    url?: string | undefined;
    /**
     * абсолютные пути каталогов клиентской сборки
     */
    dirs: string[];
};
export type BuildPluginManager = {
    createRelease: () => Promise<void>;
    uploadSourcemaps: (paths: string[]) => Promise<{
        uploaded: boolean;
        uploadedSourceMapPaths: string[];
    }>;
    /**
     * логгер менеджера: тот же объект, которым пишут его внутренности
     */
    logger?: {
        debug: (message: string, ...params: unknown[]) => void;
    } | undefined;
};
export type BuildPluginCore = {
    createSentryBuildPluginManager: (options: object, meta: {
        buildTool: string;
        loggerPrefix: string;
    }) => BuildPluginManager;
    globFiles: (patterns: string[], options: {
        root: string;
    }) => Promise<string[]>;
};
