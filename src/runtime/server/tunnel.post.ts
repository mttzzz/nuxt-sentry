import { defineHandler, getRequestIP, setResponseStatus, useRuntimeConfig } from 'nuxt/server'

// @ts-expect-error virtual module emitted by module.ts via addTemplate + alias
import { tunnelIngestUrl } from '#nuxt-sentry/config'

import { type TunnelUser, forwardEnvelope } from '../utils/tunnel-forward'

/*
 * Tunnel endpoint: проксирует Sentry envelope от клиента в *.ingest.sentry.io,
 * чтобы обходить ad-blocker'ы. https://docs.sentry.io/.../tunnel
 *
 * Перед форвардом обогащаем event/transaction items реальным client-IP +
 * (опц.) auth user payload из better-auth сессии. Без инжекта Sentry видит
 * коннект из пода k8s (egress-IP ноды) и теряет настоящий IP юзера; user
 * остаётся «anonymous» даже для залогиненных. См. masterm SentryTunnel
 * (commits 55beeef + cde00aa) — тот же паттерн для Laravel.
 *
 * Client IP резолвится через `getRequestIP(event, { xForwardedFor: true })` из nuxt/server —
 * берёт первый IP из X-Forwarded-For. В k8s + Envoy Gateway / Caddy цепочка:
 *   client → DO LB → ingress → pod (Nuxt nitro).
 * Ingress/Gateway проставляют XFF; trusted proxies — обязанность инфры, не
 * приложения (CIDR-trust в nuxt/server нет, и в healthy k8s setup XFF
 * не подделывается извне — LB перезаписывает).
 *
 * Test-mode гейт: если `runtimeConfig.testMode` (NUXT_TEST_MODE=1) или
 * `SENTRY_DISABLED=1` — отвечаем 204 без форварда. Контекст: test-image
 * билдится с NODE_ENV=production (Dockerfile target=production), поэтому
 * client-side Sentry активен и стримит envelope'ы. Без гейта тестовые
 * прогоны попадают в прод-Sentry как реальные инциденты.
 *
 * Ingest URL подставляется build-time из `addTemplate` в src/module.ts.
 *
 * Только `nuxt/server`: обработчик не привязан к h3 или Nitro, хотя модуль целиком работает на Nitro 3.
 */
export default defineHandler(async (event) => {
  const config = useRuntimeConfig() as { testMode?: boolean }

  if (config.testMode || process.env.SENTRY_DISABLED === '1') {
    setResponseStatus(event, 204)
    return null
  }

  const rawBody = Buffer.from(await event.req.arrayBuffer())
  if (rawBody.length === 0) {
    setResponseStatus(event, 400)
    return { error: 'Empty request body' }
  }

  const user = event.context.user as TunnelUser | undefined
  return forwardEnvelope(rawBody, {
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- tunnelIngestUrl is a build-time string from virtual module, safe as fetch URL
    ingestUrl: tunnelIngestUrl,
    ip: getRequestIP(event, { xForwardedFor: true }) ?? '',
    user,
  })
})
