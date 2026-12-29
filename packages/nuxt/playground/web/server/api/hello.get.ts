import { defineEventHandler } from 'nuxt/server'

export default defineEventHandler((event) => {
  return {
    message: 'hello from nitro',
    method: event.req.method,
  }
})
