import * as Effect from 'effect/Effect'

import { definePluginHooks } from '../../../../src/public/index.ts'

export default definePluginHooks(({ options }) => {
  const { events, hang, gate } = options as {
    events: string[]
    hang?: boolean
    gate?: Promise<void>
  }
  const dispose = () =>
    Effect.sync(() => {
      events.push('dispose')
    })
  if (gate) return gate.then(() => ({ dispose }))
  return Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.sync(() => events.push('acquire')),
      () =>
        Effect.sync(() => {
          events.push('release')
        }),
    )
    if (hang) {
      yield* Effect.sleep(400).pipe(
        Effect.andThen(Effect.sync(() => events.push('use'))),
        Effect.onInterrupt(() =>
          Effect.gen(function* () {
            events.push('interrupt')
            yield* Effect.sleep(20)
            events.push('cleanup')
          }),
        ),
      )
    }
    return { dispose }
  })
})
