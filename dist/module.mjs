import { useLogger, resolvePath, defineNuxtModule, createResolver, getNitroVersion, addServerImports, addTemplate, addNitroPlugin, addServerHandler, addPlugin } from '@nuxt/kit';
import { sentryVitePlugin } from '@sentry/vite-plugin';
import { defu } from 'defu';
import { existsSync, rmSync, mkdirSync, writeFileSync, openSync, closeSync, appendFileSync } from 'node:fs';
import { resolve, isAbsolute, dirname } from 'node:path';
import { EARLY_BEACON_HEAD_KEY, buildEarlyBeaconScript } from '../dist/runtime/utils/early-beacon.js';
import { createRouteMatcher } from '../dist/runtime/utils/route-patterns.js';
import { buildTunnelIngestUrl } from '../dist/runtime/utils/tunnel-ingest-url.js';
import { readdir, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';

const version = "1.1.0";

function resolveSourcePath(userPath, rootDir, srcDir) {
  let absolute;
  if (userPath.startsWith("~~/")) {
    absolute = resolve(rootDir, userPath.slice(3));
  } else if (userPath.startsWith("~/") || userPath.startsWith("@/")) {
    absolute = resolve(srcDir, userPath.slice(2));
  } else if (isAbsolute(userPath)) {
    absolute = userPath;
  } else {
    absolute = resolve(rootDir, userPath);
  }
  for (const ext of ["", ".ts", ".mts", ".js", ".mjs"]) {
    if (existsSync(absolute + ext)) {
      return absolute;
    }
  }
  return null;
}
function buildVirtualReexport(absoluteSourcePath, fallback) {
  if (absoluteSourcePath) {
    return `export { default } from ${JSON.stringify(absoluteSourcePath)}
`;
  }
  return `export default ${fallback}
`;
}
function serializeBuildLiteral(value) {
  if (Array.isArray(value)) {
    return `[${value.map((v) => serializeBuildLiteral(v)).join(",")}]`;
  }
  if (value instanceof RegExp) {
    return value.toString();
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (value === null || value === void 0) {
    return "undefined";
  }
  return JSON.stringify(value);
}
function buildReplayTemplate(enabled, sessionReplayModulePath) {
  if (enabled) {
    return `export { loadSessionReplay } from ${JSON.stringify(sessionReplayModulePath)}
`;
  }
  return "export async function loadSessionReplay() {}\n";
}

const MAP_FILE = /\.map(?:\.(?:gz|br|zst))?$/u;
async function removeMapFiles(dir) {
  if (!existsSync(dir)) {
    return 0;
  }
  const entries = await readdir(dir, { recursive: true });
  const maps = entries.filter((entry) => MAP_FILE.test(entry));
  await Promise.all(maps.map(async (entry) => rm(resolve(dir, entry), { force: true })));
  return maps.length;
}
async function stripServerSourcemaps(serverDir) {
  const removed = await removeMapFiles(resolve(serverDir));
  if (removed > 0) {
    useLogger("sentry").info(`\u0443\u0434\u0430\u043B\u0435\u043D\u043E \u0441\u0435\u0440\u0432\u0435\u0440\u043D\u044B\u0445 sourcemap'\u043E\u0432 \u0438\u0437 .output: ${removed}`);
  }
  return removed;
}
async function stripClientSourcemaps(publicDir) {
  const removed = await removeMapFiles(publicDir);
  if (removed > 0) {
    useLogger("sentry").info(`\u0443\u0434\u0430\u043B\u0435\u043D\u043E \u043A\u043B\u0438\u0435\u043D\u0442\u0441\u043A\u0438\u0445 sourcemap'\u043E\u0432 \u0438\u0437 .output/public: ${removed}`);
  }
  return removed;
}

const MAIN_FILE = "index.mjs";
const INSTRUMENT_NAME = "instrument.server";
const INSTRUMENT_FILE = `${INSTRUMENT_NAME}.mjs`;
const SECOND_ENTRY_BUILDERS = { rolldown: true, rollup: true, bun: true };
function instrumentEntryPlugin() {
  return {
    name: "@mttzzz/nuxt-sentry:instrument-entry",
    renderChunk(code, chunk) {
      if (!chunk.isEntry || chunk.fileName === INSTRUMENT_FILE) {
        return null;
      }
      return { code: `import './${INSTRUMENT_FILE}';
${code}`, map: null };
    },
    generateBundle(_options, bundle) {
      const main = Object.values(bundle).find(
        (item) => item.type === "chunk" && item.isEntry && item.fileName !== INSTRUMENT_FILE
      );
      if (main && main.fileName !== MAIN_FILE) {
        delete bundle[main.fileName];
        main.fileName = MAIN_FILE;
        bundle[MAIN_FILE] = main;
      }
    }
  };
}
function addInstrumentEntry(config, instrumentFile) {
  if (config.builder === "bun") {
    const { bun } = config;
    bun.entrypoints = [...bun.entrypoints ?? [], instrumentFile];
    bun.naming = { ...typeof bun.naming === "object" ? bun.naming : {}, entry: "[name].mjs" };
    return;
  }
  const bundler = config.rolldown ?? config.rollup;
  if (!bundler) {
    return;
  }
  const main = typeof bundler.input === "string" ? bundler.input : void 0;
  if (main === void 0) {
    throw new Error("[nuxt-sentry] \u0432\u0445\u043E\u0434 \u0441\u0431\u043E\u0440\u043A\u0438 Nitro \u2014 \u043D\u0435 \u0441\u0442\u0440\u043E\u043A\u0430: \u0434\u043E\u0431\u0430\u0432\u0438\u0442\u044C \u043E\u0442\u0434\u0435\u043B\u044C\u043D\u044B\u0439 \u0432\u0445\u043E\u0434 Sentry \u043D\u0435\u043B\u044C\u0437\u044F");
  }
  bundler.input = { index: main, [INSTRUMENT_NAME]: instrumentFile };
  bundler.output = {
    ...bundler.output,
    entryFileNames: (chunk) => chunk.name === INSTRUMENT_NAME ? INSTRUMENT_FILE : MAIN_FILE
  };
}
function setupServerBuild(nuxt, instrumentPath) {
  nuxt.hook("nitro:init", async (nitro) => {
    if (process.env.NODE_ENV !== "production") {
      return;
    }
    const instrumentFile = await resolvePath(instrumentPath);
    const { builder, inlineDynamicImports } = nitro.options;
    if (typeof builder === "string" && Object.hasOwn(SECOND_ENTRY_BUILDERS, builder) && !inlineDynamicImports) {
      nitro.options.buildPlugins = [...nitro.options.buildPlugins, instrumentEntryPlugin()];
      nitro.hooks.hook("build:config", (_nitro, config) => {
        addInstrumentEntry(config, instrumentFile);
      });
    } else {
      nitro.options.polyfills = [...nitro.options.polyfills, instrumentFile];
    }
    nitro.hooks.hook("compiled", async () => {
      await stripServerSourcemaps(nitro.options.output.serverDir);
    });
  });
}

const DEFERRED_UPLOAD_ENV = "SENTRY_DEFERRED_UPLOAD_FILE";
const WRAPPER = '"$0" "$1" "$2"; echo $? > "$2.exit"';
function uploadReleaseOptions(name) {
  return { name, setCommits: { auto: true, ignoreMissing: true }, deploy: { env: "production" } };
}
function inlinePluginOptions({ org, project, release }) {
  return {
    org,
    project,
    authToken: process.env.SENTRY_AUTH_TOKEN,
    silent: true,
    telemetry: false,
    /*
     * Карты нужны Sentry на загрузке, а не рантайму: под стартует без --enable-source-maps, браузер их не запрашивает
     * (client.sourcemap — 'hidden'). Плагин (с 11.12) кладёт каждую карту на загрузку и убирает её из бандла ДО записи в
     * выходной каталог Vite — `delete bundle[mapFileName]` в generateBundle, — так что ни в `.output/public`, ни в образ, ни
     * на CDN карты не попадают вовсе. Карта 'visible' (client.sourcemap: true) переключается в 'hidden': без комментария
     * sourceMappingURL браузер её не запрашивает. До 0.16.0 карты удалял хук `nitro:build:public-assets`: глоб плагина
     * `.output/**\/*.map` срабатывал, когда `.output/public` ещё не существовало, и не находил ничего.
     */
    sourcemaps: { deleteSourcemapsAfterUpload: true },
    ...release ? { release: uploadReleaseOptions(release) } : {}
  };
}
function deferredPluginOptions({ org, project, release }) {
  return {
    org,
    project,
    authToken: process.env.SENTRY_AUTH_TOKEN,
    silent: true,
    telemetry: false,
    sourcemaps: { upload: false, deleteSourcemapsAfterUpload: false },
    release: {
      ...release ? { name: release } : {},
      create: false,
      finalize: false,
      setCommits: false,
      deploy: false
    }
  };
}
function deferredUploadFile(env = process.env) {
  const raw = env[DEFERRED_UPLOAD_ENV]?.trim();
  return raw ? resolve(raw) : void 0;
}
function buildUploadManifest({ org, project, release }, url, dirs) {
  const sentryUrl = url?.trim();
  return {
    version: 1,
    org,
    project,
    ...release ? { release: uploadReleaseOptions(release) } : {},
    ...sentryUrl ? { url: sentryUrl } : {},
    dirs
  };
}
function startDeferredUpload(options) {
  const { file, manifest, uploaderFile, runtime = process.execPath, spawnProcess = spawn } = options;
  const logger = options.logger ?? useLogger("sentry");
  const logFile = `${file}.log`;
  const exitFile = `${file}.exit`;
  function recordFailure(error) {
    const reason = error instanceof Error ? error.message : String(error);
    try {
      writeFileSync(exitFile, "1\n");
      appendFileSync(logFile, `[nuxt-sentry] \u0437\u0430\u0433\u0440\u0443\u0437\u0447\u0438\u043A \u043D\u0435 \u0437\u0430\u043F\u0443\u0449\u0435\u043D: ${reason}
`);
    } catch {
    }
    logger.warn(`\u0437\u0430\u0433\u0440\u0443\u0437\u043A\u0430 sourcemap'\u043E\u0432 \u0432 Sentry \u043D\u0435 \u0437\u0430\u043F\u0443\u0449\u0435\u043D\u0430: ${reason}`);
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}
`);
  let logFd;
  try {
    logFd = openSync(logFile, "a");
    const child = spawnProcess("/bin/sh", ["-c", WRAPPER, runtime, uploaderFile, file], {
      detached: true,
      stdio: ["ignore", logFd, logFd]
    });
    child.once("error", recordFailure);
    if (child.pid === void 0) {
      return;
    }
    child.unref();
    writeFileSync(`${file}.pid`, `${String(child.pid)}
`);
    logger.info(`\u0437\u0430\u0433\u0440\u0443\u0437\u043A\u0430 sourcemap'\u043E\u0432 \u0432 Sentry \u0443\u0448\u043B\u0430 \u0432 \u0444\u043E\u043D: pid ${String(child.pid)}, \u0436\u0443\u0440\u043D\u0430\u043B ${logFile}`);
  } catch (error) {
    recordFailure(error);
  } finally {
    if (logFd !== void 0) {
      closeSync(logFd);
    }
  }
}
function deferredUploadVitePlugin(options, start = startDeferredUpload) {
  let started = false;
  return {
    name: "@mttzzz/nuxt-sentry:deferred-upload",
    apply: "build",
    applyToEnvironment(environment) {
      return environment.name === "client";
    },
    writeBundle: {
      order: "post",
      handler(outputOptions) {
        if (started || !outputOptions.dir) {
          return;
        }
        started = true;
        try {
          start({
            file: options.file,
            uploaderFile: options.uploaderFile,
            manifest: buildUploadManifest(options, options.url, [resolve(outputOptions.dir)])
          });
        } catch (error) {
          useLogger("sentry").warn(
            `\u0437\u0430\u0433\u0440\u0443\u0437\u043A\u0430 sourcemap'\u043E\u0432 \u0432 Sentry \u043D\u0435 \u0437\u0430\u043F\u0443\u0449\u0435\u043D\u0430: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }
    }
  };
}
function hideClientSourcemaps({ options }) {
  if (options.sourcemap.client === true || options.sourcemap.client === void 0) {
    options.sourcemap.client = "hidden";
  }
  if (options.vite.build?.sourcemap === true) {
    options.vite.build.sourcemap = "hidden";
  }
}
function forgetPreviousUpload(file) {
  for (const suffix of [".exit", ".pid"]) {
    rmSync(`${file}${suffix}`, { force: true });
  }
}
function setupDeferredUpload({ nuxt, ...options }) {
  hideClientSourcemaps(nuxt);
  forgetPreviousUpload(options.file);
  nuxt.hook("nitro:build:public-assets", async (nitro) => {
    await stripClientSourcemaps(nitro.options.output.publicDir);
  });
  nuxt.hook("nitro:init", (nitro) => {
    nitro.hooks.hook("compiled", async () => {
      await stripClientSourcemaps(nitro.options.output.publicDir);
    });
  });
  return [...sentryVitePlugin(deferredPluginOptions(options)), deferredUploadVitePlugin(options)];
}

const DEFAULTS = {
  org: "pushka-biz",
  tunnelEndpoint: "/api/sentry-tunnel",
  tracesSampleRate: 0.1,
  queueTracesSampleRate: 0.1,
  replay: true,
  replaysSessionSampleRate: 0.1,
  replaysOnErrorSampleRate: 0.1,
  tracePropagationTargets: [/^\/api\//u],
  additionalIgnorePatterns: [],
  ignoredRoutes: ["/api/sentry-tunnel", "/_nuxt", "/api/ws", "/api/health", "/__nuxt_error"],
  excludeLocalhostInProd: true,
  clientDisabledRoutes: []
};
const module$1 = defineNuxtModule({
  meta: {
    name: "@mttzzz/nuxt-sentry",
    configKey: "sentry",
    /*
     * Nuxt ≥ 4.7 и Nitro 3: серверный код модуля — плагины Nitro 3 (`nitro3`) и обработчик на `nuxt/server`. Модуль 1.x не
     * содержит ветки под Nitro 2 (nitropack); проекты на Nitro 2 остаются на 0.x. `server: 'nitro3'` — декларация для слоя
     * совместимости Nuxt (nitroLegacy): код модуля написан под Nitro 3 и обёртки h3 v1 ему не нужны.
     */
    compatibility: { nuxt: ">=4.7.0", server: "nitro3" }
  },
  defaults: {},
  setup(opts, nuxt) {
    const resolver = createResolver(import.meta.url);
    if (getNitroVersion(nuxt) !== 3) {
      throw new Error(
        "[nuxt-sentry] \u043C\u043E\u0434\u0443\u043B\u044C 1.x \u0440\u0430\u0431\u043E\u0442\u0430\u0435\u0442 \u0442\u043E\u043B\u044C\u043A\u043E \u043D\u0430 Nitro 3: \u0434\u043E\u0431\u0430\u0432\u044C\u0442\u0435 `nitro` \u0432 dependencies \u043F\u0440\u043E\u0435\u043A\u0442\u0430 (Nuxt \u2265 4.7 \u0432\u044B\u0431\u0435\u0440\u0435\u0442 Nitro 3 \u043F\u043E package.json). \u041F\u0440\u043E\u0435\u043A\u0442\u0443 \u043D\u0430 Nitro 2 (nitropack) \u043D\u0443\u0436\u0435\u043D @mttzzz/nuxt-sentry 0.x."
      );
    }
    addServerImports([
      {
        name: "instrumentPostgresJs",
        from: resolver.resolve("./runtime/utils/instrument-postgres-js")
      },
      {
        name: "createLogger",
        from: resolver.resolve("./runtime/utils/logger")
      },
      {
        name: "createLoggerWithSink",
        from: resolver.resolve("./runtime/utils/logger")
      },
      {
        name: "withCronMonitor",
        from: resolver.resolve("./runtime/utils/sentry-cron")
      },
      {
        name: "defineSentryTask",
        from: resolver.resolve("./runtime/utils/define-sentry-task")
      }
    ]);
    if (nuxt.options._prepare) {
      return;
    }
    if (!opts.dsn) {
      throw new Error("[nuxt-sentry] `sentry.dsn` is required.");
    }
    if (!opts.project) {
      throw new Error("[nuxt-sentry] `sentry.project` is required.");
    }
    if (!opts.cachePrefix) {
      throw new Error("[nuxt-sentry] `sentry.cachePrefix` is required.");
    }
    const resolved = {
      dsn: opts.dsn,
      project: opts.project,
      cachePrefix: opts.cachePrefix,
      org: opts.org ?? DEFAULTS.org,
      tunnelEndpoint: opts.tunnelEndpoint ?? DEFAULTS.tunnelEndpoint,
      tracesSampleRate: opts.tracesSampleRate ?? DEFAULTS.tracesSampleRate,
      queueTracesSampleRate: opts.queueTracesSampleRate ?? DEFAULTS.queueTracesSampleRate,
      replay: opts.replay ?? DEFAULTS.replay,
      replaysSessionSampleRate: opts.replaysSessionSampleRate ?? DEFAULTS.replaysSessionSampleRate,
      replaysOnErrorSampleRate: opts.replaysOnErrorSampleRate ?? DEFAULTS.replaysOnErrorSampleRate,
      tracePropagationTargets: opts.tracePropagationTargets ?? DEFAULTS.tracePropagationTargets,
      additionalIgnorePatterns: opts.additionalIgnorePatterns ?? DEFAULTS.additionalIgnorePatterns,
      ignoredRoutes: opts.ignoredRoutes ?? DEFAULTS.ignoredRoutes,
      excludeLocalhostInProd: opts.excludeLocalhostInProd ?? DEFAULTS.excludeLocalhostInProd,
      client: { disabledRoutes: opts.client?.disabledRoutes ?? DEFAULTS.clientDisabledRoutes }
    };
    createRouteMatcher(resolved.client.disabledRoutes);
    const tunnelIngestUrl = buildTunnelIngestUrl(resolved.dsn);
    const releaseRaw = process.env.SENTRY_RELEASE?.trim();
    const release = releaseRaw && releaseRaw.length > 0 ? releaseRaw : void 0;
    const instrumentServer = process.env.NODE_ENV === "production";
    const publicConfig = {
      dsn: resolved.dsn,
      project: resolved.project,
      cachePrefix: resolved.cachePrefix,
      org: resolved.org,
      tunnelEndpoint: resolved.tunnelEndpoint,
      tracesSampleRate: resolved.tracesSampleRate,
      queueTracesSampleRate: resolved.queueTracesSampleRate,
      replaysSessionSampleRate: resolved.replaysSessionSampleRate,
      replaysOnErrorSampleRate: resolved.replaysOnErrorSampleRate,
      ignoredRoutes: resolved.ignoredRoutes,
      excludeLocalhostInProd: resolved.excludeLocalhostInProd,
      release
    };
    nuxt.options.runtimeConfig.public.sentry = defu(
      nuxt.options.runtimeConfig.public.sentry,
      publicConfig
    );
    const buildConfigTpl = addTemplate({
      filename: "nuxt-sentry-build-config.mjs",
      write: true,
      getContents: () => [
        `export const dsn = ${serializeBuildLiteral(resolved.dsn)}`,
        `export const project = ${serializeBuildLiteral(resolved.project)}`,
        `export const cachePrefix = ${serializeBuildLiteral(resolved.cachePrefix)}`,
        `export const tunnelIngestUrl = ${serializeBuildLiteral(tunnelIngestUrl)}`,
        `export const tracesSampleRate = ${serializeBuildLiteral(resolved.tracesSampleRate)}`,
        `export const ignoredRoutes = ${serializeBuildLiteral(resolved.ignoredRoutes)}`,
        `export const tracePropagationTargets = ${serializeBuildLiteral(resolved.tracePropagationTargets)}`,
        `export const additionalIgnorePatterns = ${serializeBuildLiteral(resolved.additionalIgnorePatterns)}`,
        `export const disabledRoutes = ${serializeBuildLiteral(resolved.client.disabledRoutes)}`,
        `export const queueTracesSampleRate = ${serializeBuildLiteral(resolved.queueTracesSampleRate)}`,
        `export const release = ${serializeBuildLiteral(release)}`,
        `export const instrumentInjected = ${serializeBuildLiteral(instrumentServer)}`,
        ""
      ].join("\n")
    });
    function resolvePathOptionOrThrow(optionName, userPath) {
      if (!userPath) {
        return null;
      }
      const resolvedAbs = resolveSourcePath(userPath, nuxt.options.rootDir, nuxt.options.srcDir);
      if (!resolvedAbs) {
        throw new Error(
          `[nuxt-sentry] sentry.${optionName} = ${JSON.stringify(userPath)}: file not found.
Hint: in Nuxt 4 \`~/\` points to \`app/\` (Vue side), \`~~/\` to project root.
Server-side files (e.g. server/utils/error-filter.ts) need \`~~/server/...\`.`
        );
      }
      return resolvedAbs;
    }
    const errorFilterPath = resolvePathOptionOrThrow("errorReportFilter", opts.errorReportFilter);
    const errorEnricherPath = resolvePathOptionOrThrow("errorReportEnricher", opts.errorReportEnricher);
    const errorFilterTpl = addTemplate({
      filename: "nuxt-sentry-error-filter.mjs",
      write: true,
      getContents: () => buildVirtualReexport(errorFilterPath, "() => true")
    });
    const errorEnricherTpl = addTemplate({
      filename: "nuxt-sentry-error-enricher.mjs",
      write: true,
      getContents: () => buildVirtualReexport(errorEnricherPath, "() => ({})")
    });
    const replayTpl = addTemplate({
      filename: "nuxt-sentry-replay.mjs",
      write: true,
      getContents: () => buildReplayTemplate(resolved.replay, resolver.resolve("./runtime/utils/session-replay"))
    });
    nuxt.options.alias ??= {};
    nuxt.options.alias["#nuxt-sentry/config"] = buildConfigTpl.dst;
    nuxt.options.alias["#nuxt-sentry/error-filter"] = errorFilterTpl.dst;
    nuxt.options.alias["#nuxt-sentry/error-enricher"] = errorEnricherTpl.dst;
    nuxt.options.alias["#nuxt-sentry/replay"] = replayTpl.dst;
    nuxt.options.routeRules = defu(nuxt.options.routeRules, {
      [resolved.tunnelEndpoint]: { cors: true }
    });
    addNitroPlugin({ nitro3: resolver.resolve("./runtime/server/plugin-capture-errors") });
    addNitroPlugin({ nitro3: resolver.resolve("./runtime/server/plugin-user-context") });
    addServerHandler({
      route: resolved.tunnelEndpoint,
      method: "post",
      handler: { nuxt: resolver.resolve("./runtime/server/tunnel.post") }
    });
    addPlugin({
      src: resolver.resolve("./runtime/plugin.client"),
      mode: "client"
    });
    if (!nuxt.options.dev) {
      nuxt.options.app.head.script ??= [];
      nuxt.options.app.head.script.push({
        key: EARLY_BEACON_HEAD_KEY,
        tagPosition: "head",
        innerHTML: buildEarlyBeaconScript({
          dsn: resolved.dsn,
          tunnelEndpoint: resolved.tunnelEndpoint,
          release,
          excludeLocalhostInProd: resolved.excludeLocalhostInProd,
          disabledRoutes: resolved.client.disabledRoutes,
          version
        })
      });
    }
    if (process.env.NODE_ENV === "production" && process.env.SENTRY_AUTH_TOKEN) {
      process.env.SENTRY_CLI_NO_TELEMETRY ??= "1";
      nuxt.options.vite.plugins ??= [];
      const plugins = Array.isArray(nuxt.options.vite.plugins) ? nuxt.options.vite.plugins : [nuxt.options.vite.plugins];
      const identity = { org: resolved.org, project: resolved.project, release };
      const deferredFile = deferredUploadFile();
      if (deferredFile) {
        plugins.push(
          ...setupDeferredUpload({
            nuxt,
            file: deferredFile,
            uploaderFile: resolver.resolve("./runtime/sourcemap-upload-cli.js"),
            url: process.env.SENTRY_URL,
            ...identity
          })
        );
      } else {
        plugins.push(sentryVitePlugin(inlinePluginOptions(identity)));
      }
      nuxt.options.vite.plugins = plugins;
    }
    setupServerBuild(nuxt, resolver.resolve("./runtime/instrument.server"));
  }
});

export { module$1 as default };
