import { defineRuntimePlanner } from '@nmtjs/neem'

// The test passes its plan through the runtime environment.
export default defineRuntimePlanner(() => {
  const plan = process.env.NEEM_EFFECT_TEST_PLAN ?? '[]'
  if (plan === 'uncloneable') return { workers: [() => undefined] }
  if (plan === 'structured')
    return {
      workers: [
        { id: 'structured', payload: new Map([[5n, new Uint8Array([42])]]) },
      ],
    }
  return { workers: JSON.parse(plan) as unknown[] }
})
