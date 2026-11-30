import { defineHandler } from 'nuxt/server'

export default defineHandler(() => {
  throw new Error('fixture-default: triggered unhandled')
})
