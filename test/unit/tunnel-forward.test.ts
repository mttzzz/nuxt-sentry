import { describe, expect, it, vi } from 'vitest'

import { forwardEnvelope } from '../../src/runtime/utils/tunnel-forward'

const INGEST = 'https://o0.ingest.sentry.io/api/9999/envelope/'

function envelopeOf(event: Record<string, unknown>): Buffer {
  return Buffer.from(
    [JSON.stringify({ event_id: 'e'.repeat(32) }), JSON.stringify({ type: 'event' }), JSON.stringify(event), ''].join(
      '\n',
    ),
  )
}

function eventOf(envelope: Uint8Array): Record<string, unknown> {
  const lines = Buffer.from(envelope).toString('utf8').split('\n')
  return JSON.parse(lines[2] ?? '{}') as Record<string, unknown>
}

describe('forwardEnvelope', () => {
  it('POST в ingest с application/x-sentry-envelope; user и client-IP подставлены в event', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(new Response('{}', { status: 200 })))

    const result = await forwardEnvelope(envelopeOf({ message: 'client' }), {
      ingestUrl: INGEST,
      ip: '203.0.113.7',
      user: { id: 'u1', email: 'u1@example.com', name: 'User One' },
      fetchImpl,
    })

    expect(result).toEqual({ status: 200 })
    expect(fetchImpl).toHaveBeenCalledOnce()
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(INGEST)
    expect(init.method).toBe('POST')
    expect(init.headers).toEqual({ 'Content-Type': 'application/x-sentry-envelope' })
    expect(eventOf(init.body as Uint8Array).user).toEqual({
      id: 'u1',
      email: 'u1@example.com',
      username: 'User One',
      ip_address: '203.0.113.7',
    })
  })

  it('без пользователя и IP envelope уходит как есть, байт в байт', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(new Response('{}', { status: 200 })))
    const body = envelopeOf({ message: 'anonymous' })

    await forwardEnvelope(body, { ingestUrl: INGEST, ip: '', fetchImpl })

    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(Buffer.from(init.body as Uint8Array).equals(body)).toBe(true)
  })

  it('статус ответа ingest возвращается клиенту как есть', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(new Response('{}', { status: 429 })))
    expect(await forwardEnvelope(envelopeOf({}), { ingestUrl: INGEST, ip: '', fetchImpl })).toEqual({ status: 429 })
  })

  it('сбой сети не роняет запрос: клиенту уходит 200 с tunnelError (SDK статус не читает)', async () => {
    const fetchImpl = vi.fn(() => Promise.reject(new Error('connect ECONNREFUSED')))
    expect(await forwardEnvelope(envelopeOf({}), { ingestUrl: INGEST, ip: '', fetchImpl })).toEqual({
      status: 200,
      tunnelError: true,
    })
  })
})
