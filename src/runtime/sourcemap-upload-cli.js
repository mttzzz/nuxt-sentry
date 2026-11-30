#!/usr/bin/env node
import { runUpload } from './sourcemap-upload.js'

/*
 * Точка входа загрузчика карт, bin `nuxt-sentry-upload <манифест>`; логика — в sourcemap-upload.js. Выходит сам, не ожидая
 * опустения цикла событий: код выхода читает оболочка-обёртка из src/sourcemap-plugin.ts, а соединения CLI Sentry могут
 * держать процесс живым.
 */
process.exit(await runUpload({ argv: process.argv.slice(2), env: process.env }))
