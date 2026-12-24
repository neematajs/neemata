import { defineRuntimeWorker } from '@nmtjs/neem'
// The test writes both packages into this case's node_modules.
import { eager, fail } from 'eager-dependency'

import { reason } from './reason.ts'

// Keep the minifier from inlining fail into probe. The source map test
// needs a dependency frame and a distinct application call site.
export { fail }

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
