import { beforeEach, describe, expect, it, vi } from 'vitest'

const captureExceptionMock = vi.fn()
const setExtrasMock = vi.fn()
const setTagsMock = vi.fn()
// oxlint-disable-next-line promise/prefer-await-to-callbacks -- mock factory callback for vi.fn, not a promise callback
const withScopeMock = vi.fn((cb: (scope: { setExtras: typeof setExtrasMock; setTags: typeof setTagsMock }) => void) => {
  // oxlint-disable-next-line promise/prefer-await-to-callbacks -- invoking the captured callback synchronously in test double
  cb({ setExtras: setExtrasMock, setTags: setTagsMock })
})

vi.mock('@sentry/bun', () => ({
  captureException: captureExceptionMock,
  withScope: withScopeMock,
}))

const { captureNitroError } = await import('../../src/runtime/utils/capture-nitro-error')

/* Событие запроса Nitro 3 (h3 v2): веб-стандартный Request и разобранный URL. */
function makeEvent(path: string, method: string, headers: Record<string, string> = {}) {
  const url = new URL(path, 'http://localhost:3000')
  return { req: new Request(url, { method, headers }), url }
}

/* Как h3 v2 заворачивает неожиданную ошибку обработчика (prepareResponse): HTTPError с `cause` и `unhandled`. */
function wrapUnhandled(original: Error, status = 500) {
  const wrapper = Object.assign(new Error(original.message, { cause: original }), {
    name: 'HTTPError',
    status,
    unhandled: true,
  })
  wrapper.stack = original.stack
  return wrapper
}

describe('captureNitroError', () => {
  beforeEach(() => {
    captureExceptionMock.mockClear()
    setExtrasMock.mockClear()
    withScopeMock.mockClear()
    setTagsMock.mockClear()
  })

  it('форвардит unhandled raw-ошибку (без статуса) с url/method в extras', () => {
    const error = new Error('boom')
    captureNitroError(error, { event: makeEvent('/api/foo?x=1', 'GET') })

    expect(captureExceptionMock).toHaveBeenCalledOnce()
    const [errArg, hint] = captureExceptionMock.mock.calls[0] as [unknown, Record<string, unknown>]
    expect(errArg).toBe(error)
    expect(hint).toMatchObject({ mechanism: { handled: false, type: 'nitro' } })
    expect(setExtrasMock).toHaveBeenCalledWith(expect.objectContaining({ url: '/api/foo', method: 'GET' }))
  })

  it('форвардит 5xx-ошибку со статусом `status` (h3 v2) и со статусом `statusCode` (алиас, старый код)', () => {
    captureNitroError(Object.assign(new Error('Driver error'), { status: 500 }), {
      event: makeEvent('/api/x', 'POST'),
    })
    captureNitroError(Object.assign(new Error('Legacy error'), { statusCode: 502 }), {
      event: makeEvent('/api/x', 'POST'),
    })
    expect(captureExceptionMock).toHaveBeenCalledTimes(2)
  })

  it('НЕ шлёт 4xx (forbidden/notFound/validation): и по `status`, и по `statusCode`', () => {
    const forbidden = Object.assign(new Error('forbidden'), { status: 403 })
    const notFound = Object.assign(new Error('not found'), { status: 404 })
    const validation = Object.assign(new Error('validation'), { statusCode: 422 })

    captureNitroError(forbidden, { event: makeEvent('/api/a', 'GET') })
    captureNitroError(notFound, { event: makeEvent('/api/b', 'GET') })
    captureNitroError(validation, { event: makeEvent('/api/c', 'POST') })

    expect(captureExceptionMock).not.toHaveBeenCalled()
    expect(withScopeMock).not.toHaveBeenCalled()
  })

  it('работает без event в context', () => {
    const error = new Error('boot error')
    captureNitroError(error, {})
    expect(captureExceptionMock).toHaveBeenCalledOnce()
    expect(setExtrasMock).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'Unknown URL', method: 'Unknown Method' }),
    )
  })
})

describe('captureNitroError — обёртка h3 v2 для неожиданной ошибки', () => {
  beforeEach(() => {
    captureExceptionMock.mockClear()
    setExtrasMock.mockClear()
    withScopeMock.mockClear()
    setTagsMock.mockClear()
  })

  it('в Sentry уходит исходная ошибка (её тип), а не обёртка HTTPError', () => {
    const original = new TypeError('Cannot read properties of undefined')
    captureNitroError(wrapUnhandled(original), { event: makeEvent('/api/x', 'GET') })

    expect(captureExceptionMock).toHaveBeenCalledOnce()
    expect(captureExceptionMock.mock.calls[0]?.[0]).toBe(original)
  })

  it('extras (data, cause) берутся у исходной ошибки: cause обёртки — она сама — не дублируется', () => {
    const upstream = Object.assign(new Error('S3 denied'), { name: 'AWSError', $metadata: { httpStatusCode: 403 } })
    const original = Object.assign(new Error('upload failed', { cause: upstream }), { data: { code: 'E_UPLOAD' } })
    captureNitroError(wrapUnhandled(original), { event: makeEvent('/api/up', 'PUT') })

    const [extras] = setExtrasMock.mock.calls[0] as [Record<string, unknown>]
    expect(extras).toMatchObject({ appData: { code: 'E_UPLOAD' } })
    expect(extras.cause).toMatchObject({ name: 'AWSError', message: 'S3 denied', httpStatusCode: 403 })
  })

  it('намеренно брошенный createError 500 (без unhandled) уходит как есть, с cause в extras', () => {
    const upstream = new Error('upstream down')
    const deliberate = Object.assign(new Error('Driver error', { cause: upstream }), { name: 'HTTPError', status: 500 })
    captureNitroError(deliberate, { event: makeEvent('/api/x', 'GET') })

    expect(captureExceptionMock.mock.calls[0]?.[0]).toBe(deliberate)
    const [extras] = setExtrasMock.mock.calls[0] as [Record<string, unknown>]
    expect(extras.cause).toMatchObject({ message: 'upstream down' })
  })

  it('обёртка с 4xx-статусом (ошибка с statusCode 403 без HTTPError) не шлётся: статус смотрим у обёртки', () => {
    const original = Object.assign(new Error('forbidden by guard'), { statusCode: 403 })
    captureNitroError(wrapUnhandled(original, 403), { event: makeEvent('/api/x', 'GET') })
    expect(captureExceptionMock).not.toHaveBeenCalled()
  })

  it('filter и enricher получают ошибку как её отдал хук (обёртку), а в Sentry уходит исходная', () => {
    const filter = vi.fn().mockReturnValue(true)
    const enricher = vi.fn().mockReturnValue({})
    const original = new Error('boom')
    const wrapper = wrapUnhandled(original)
    const event = makeEvent('/api/x', 'GET')

    captureNitroError(wrapper, { event }, { filter, enricher })

    expect(filter).toHaveBeenCalledWith(wrapper)
    expect(enricher).toHaveBeenCalledWith(wrapper, event)
    expect(captureExceptionMock.mock.calls[0]?.[0]).toBe(original)
  })
})

describe('captureNitroError — filter + enricher', () => {
  beforeEach(() => {
    captureExceptionMock.mockClear()
    setExtrasMock.mockClear()
    withScopeMock.mockClear()
    setTagsMock.mockClear()
  })

  it('пропускает событие если filter возвращает false', () => {
    const filter = vi.fn().mockReturnValue(false)
    const enricher = vi.fn().mockReturnValue({})
    captureNitroError(new Error('skipped'), { event: makeEvent('/x', 'GET') }, { filter, enricher })
    expect(filter).toHaveBeenCalledOnce()
    expect(captureExceptionMock).not.toHaveBeenCalled()
  })

  it('пропускает событие на дефолтных опциях (filter=true) если 4xx', () => {
    const filter = vi.fn().mockReturnValue(true)
    const enricher = vi.fn().mockReturnValue({})
    const error = Object.assign(new Error('forbidden'), { status: 403 })
    captureNitroError(error, { event: makeEvent('/x', 'GET') }, { filter, enricher })
    expect(captureExceptionMock).not.toHaveBeenCalled()
    expect(filter).not.toHaveBeenCalled()
  })

  it("enricher merge: extras enricher'а попадают в setExtras поверх default + buildSentryReport", () => {
    const filter = vi.fn().mockReturnValue(true)
    const enricher = vi.fn().mockReturnValue({ extra: { custom: 'value' }, tags: { kind: 'upstream' } })
    const error = Object.assign(new Error('upstream 500'), {
      status: 500,
      data: { code: 'E_X' },
      cause: { name: 'AWSError', message: 'denied' },
    })
    const event = makeEvent('/api/x', 'POST', { a: 'b' })

    captureNitroError(error, { event }, { filter, enricher })

    expect(setExtrasMock).toHaveBeenCalledOnce()
    const [extras] = setExtrasMock.mock.calls[0] as [Record<string, unknown>]
    expect(extras).toMatchObject({
      url: '/api/x',
      method: 'POST',
      appData: { code: 'E_X' },
      custom: 'value',
    })
    expect(extras.cause).toMatchObject({ name: 'AWSError', message: 'denied' })
    expect(setTagsMock).toHaveBeenCalledWith({ source: 'nitro-error-hook', kind: 'upstream' })

    expect(captureExceptionMock).toHaveBeenCalledWith(
      error,
      expect.objectContaining({ mechanism: { handled: false, type: 'nitro' } }),
    )
  })

  it('без options — работает как раньше (legacy compat)', () => {
    const error = new Error('boom')
    captureNitroError(error, { event: makeEvent('/x', 'GET') })
    expect(captureExceptionMock).toHaveBeenCalledOnce()
    expect(setExtrasMock).toHaveBeenCalledWith(
      expect.objectContaining({
        url: '/x',
        method: 'GET',
      }),
    )
  })
})
