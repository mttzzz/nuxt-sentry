import { enrichEnvelope } from './enrich-envelope'

export interface TunnelUser {
  id?: string
  email?: string
  name?: string | null
}

export interface TunnelForwardInput {
  /* Ingest-URL Sentry из DSN (utils/tunnel-ingest-url.ts). */
  ingestUrl: string
  /* Client IP из X-Forwarded-For; пусто — IP не подставляется. */
  ip: string
  /* Пользователь из `event.context.user` (auth-resolver проекта), если он есть. */
  user?: TunnelUser
  fetchImpl?: typeof fetch
}

export interface TunnelForwardResult {
  status: number
  tunnelError?: true
}

/*
 * Хвост tunnel-эндпоинта (runtime/server/tunnel.post.ts): обогащает envelope реальным client-IP и пользователем и
 * форвардит в ingest Sentry. Вынесен из обработчика, чтобы тест гонял его без рантайма Nuxt.
 *
 * Результат Sentry SDK игнорирует, поэтому сбой сети не роняет запрос: клиенту уходит `{ status: 200, tunnelError: true }`.
 */
export async function forwardEnvelope(rawBody: Buffer, input: TunnelForwardInput): Promise<TunnelForwardResult> {
  const { ingestUrl, ip, user, fetchImpl = fetch } = input
  const body = enrichEnvelope(rawBody, {
    ip,
    user: {
      id: user?.id,
      email: user?.email,
      username: user?.name ?? undefined,
    },
  })

  try {
    const response = await fetchImpl(ingestUrl, {
      /* Buffer типизирован над ArrayBufferLike, BodyInit ждёт ArrayBufferView<ArrayBuffer>;
         Buffer из arrayBuffer()/Buffer.concat всегда лежит на ArrayBuffer, не на SharedArrayBuffer. */
      body: body as Uint8Array<ArrayBuffer>,
      headers: {
        'Content-Type': 'application/x-sentry-envelope',
      },
      method: 'POST',
    })

    return { status: response.status }
  } catch {
    /* SDK игнорит статус ответа от tunnel; не роняем приложение. */
    return { status: 200, tunnelError: true }
  }
}
