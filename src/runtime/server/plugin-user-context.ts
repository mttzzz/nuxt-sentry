import * as Sentry from '@sentry/bun'
import type { NitroAppPlugin } from 'nitro/types'
import { type RequestEvent, getRequestIP } from 'nuxt/server'

interface MaybeUser {
  id?: string
  email?: string
  name?: string | null
}

/*
 * Обогащает Sentry isolation scope данными пользователя + реальным client IP
 * из X-Forwarded-For. Для server-side captured errors (nitro hooks 'error',
 * unhandled rejection в API-эндпоинтах) Sentry-Bun SDK берёт remote IP из
 * сокета — в k8s это internal pod-IP, не настоящий клиент. `getRequestIP(event, { xForwardedFor: true })`
 * из nuxt/server парсит первый IP из XFF, который ставит LB/ingress.
 *
 * Если auth-resolver-плагин проекта заполнил `event.context.user` (better-auth
 * / nuxt-authorization), копируем id/email/username. Если нет — set'им только
 * ip_address как анонимного юзера (Sentry умеет — это валидный setUser-payload).
 *
 * Хук Nitro 3 `response` вместо `afterResponse` Nitro 2 (его в Nitro 3 нет): он отрабатывает, когда ответ уже собран, но ещё
 * не отправлен. Ошибка обработчика ловится раньше (хук `error` идёт до `response`), так что её событие пользователя несёт.
 * На `response` чистим scope, чтобы между запросами не утекали данные.
 */
export default function userContextPlugin(nitroApp: Parameters<NitroAppPlugin>[0]): void {
  nitroApp.hooks.hook('request', (hookEvent) => {
    /* Хук Nitro типизирует событие урезанным HTTPEvent (одно поле `req`), а приходит в него H3Event — то самое событие, которое получает обработчик nuxt/server. */
    const event = hookEvent as unknown as RequestEvent
    const user = event.context.user as MaybeUser | undefined
    const ip = getRequestIP(event, { xForwardedFor: true }) ?? undefined

    if (user?.id) {
      Sentry.setUser({
        id: user.id,
        email: user.email,
        username: user.name ?? undefined,
        ip_address: ip,
      })
    } else if (ip) {
      Sentry.setUser({ ip_address: ip })
    }
  })

  nitroApp.hooks.hook('response', () => {
    Sentry.setUser(null)
  })
}
