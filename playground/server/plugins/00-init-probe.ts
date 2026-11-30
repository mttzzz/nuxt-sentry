import * as Sentry from '@sentry/bun'

/*
 * Проба порядка: серверный Sentry.init модуля обязан выполниться раньше кода приложения. Значение снимается при
 * ИСПОЛНЕНИИ этого модуля — он статический импорт графа сервера (плагин Nitro), — а не при вызове плагина уже после
 * старта Nitro. Читает его /api/__probe (тот же экземпляр модуля); смоук сборки (test/e2e/nitro-v3-server.test.ts) ждёт
 * `true` у каждого сборщика Nitro.
 */
export const initProbe = { initializedAtImport: Sentry.isInitialized() }

export default function initProbePlugin(): void {}
