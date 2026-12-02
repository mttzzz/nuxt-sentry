import { describe, expect, it } from 'vitest'

import { toLoadTimeoutEvent, type LoadTimeoutDetail } from '../../src/runtime/utils/load-timeout-report'
import {
  BOOT_DETAIL,
  BOOT_EVENT,
  NETWORK_DETAIL,
  NETWORK_EVENT,
  STOPPED_DETAIL,
  STOPPED_EVENT,
  detailWith,
  type ExpectedReport,
} from './helpers/load-timeout-details'

/*
 * Флаг domContentLoaded (guard ≥ 1.1.0) — по нему остановленная загрузка (KP-MODMB-COM-1N) отличима от зависшего
 * старта. Флаг только в теге и в контексте: заголовок, fingerprint и стадия остаются, issue группируются как раньше.
 */
describe('отчёт о watchdog-е: остановленная загрузка отличима от зависшего старта (guard ≥ 1.1.0)', () => {
  it('остановленная загрузка (readyState complete, domContentLoaded false): тег и контекст, остальное как у boot', () => {
    expect(toLoadTimeoutEvent(STOPPED_DETAIL)).toEqual(STOPPED_EVENT)
  })

  it('guard ≤ 1.0.0 (поля нет вовсе): ни тега load.domContentLoaded, ни ключа контекста', () => {
    const event = toLoadTimeoutEvent(BOOT_DETAIL)

    expect(Object.keys(event.tags ?? {})).not.toContain('load.domContentLoaded')
    expect(Object.keys(event.contexts?.load ?? {})).not.toContain('domContentLoaded')
  })

  describe.each<[string, LoadTimeoutDetail, ExpectedReport]>([
    ['network', NETWORK_DETAIL, NETWORK_EVENT],
    ['boot', BOOT_DETAIL, BOOT_EVENT],
  ])('стадия %s', (_stage, detail, report) => {
    it.each([
      [true, 'true'],
      [false, 'false'],
    ])('domContentLoaded %s: тег и контекст, заголовок и fingerprint прежние', (value, tag) => {
      expect(toLoadTimeoutEvent(detailWith(detail, { domContentLoaded: value }))).toEqual({
        ...report,
        tags: { ...report.tags, 'load.domContentLoaded': tag },
        contexts: { load: { ...report.contexts.load, domContentLoaded: value } },
      })
    })
  })
})
