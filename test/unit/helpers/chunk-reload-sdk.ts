import type { Breadcrumb, Event } from '@sentry/core'
import { vi, type Mock } from 'vitest'

import type { ChunkReloadSdk } from '../../../src/runtime/utils/chunk-reload-report'

/*
 * Шпионы на два вызова Sentry, которые SDK-путь отчёта о сбоях чанков берёт у SDK (ChunkReloadSdk): событие — для
 * причин с отчётом, breadcrumb — для `not-stale`. Тест проверяет, какой из двух вызовов сделан и с чем.
 */
export interface SdkSpies extends ChunkReloadSdk {
  captureEvent: Mock<(event: Event) => void>
  addBreadcrumb: Mock<(breadcrumb: Breadcrumb) => void>
}

export function createSdkSpies(): SdkSpies {
  return {
    captureEvent: vi.fn<(event: Event) => void>(),
    addBreadcrumb: vi.fn<(breadcrumb: Breadcrumb) => void>(),
  }
}
