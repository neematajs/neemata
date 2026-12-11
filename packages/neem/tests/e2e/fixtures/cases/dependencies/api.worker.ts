import { defineRuntimeWorker } from '@nmtjs/neem'
// The test writes both packages into this case's node_modules.
import { eager, fail } from 'eager-dependency'

// Evaluated before the dependency, so one chunk has it before it.
import { reason } from './reason.ts'

// Not ASCII, so the output's charset decides how it is written.
export const greeting = `привет, ${eager}`

/** Throws inside the dependency. */
export const probe = () => fail(reason())

export default defineRuntimeWorker({
  definition: undefined,
  createRuntime() {
    return {
      async start() {
        const { lazy } = await import('lazy-dependency')
        if (!lazy) throw new Error('lazy-dependency did not load')
      },
      stop() {},
    }
  },
})
