import { defineHandler } from 'nuxt/server'

import { initProbe } from '../plugins/00-init-probe'

/* Отдаёт пробу порядка init из server/plugins/00-init-probe.ts. */
export default defineHandler(() => initProbe)
