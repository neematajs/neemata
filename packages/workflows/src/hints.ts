import * as Effect from 'effect/Effect'
import * as Latch from 'effect/Latch'

import type { Command } from './model.ts'

export const KIND = 'kind:'
export const TOPIC = 'topic:'

/** Each subscription has one latch, shared by all the messages it wants. */
export function subscriptions() {
  const listeners = new Map<string, Set<Latch.Latch>>()

  const hint = (message?: string) => {
    if (message === undefined) {
      // After reconnecting, any topic could have changed while disconnected.
      for (const group of listeners.values()) {
        for (const latch of group) latch.openUnsafe()
      }
    } else {
      for (const latch of listeners.get(message) ?? []) latch.openUnsafe()
    }
  }

  const subscribed = (messages: readonly string[]) =>
    Effect.map(
      Effect.acquireRelease(
        Effect.sync(() => {
          const latch = Latch.makeUnsafe()
          for (const message of messages) {
            const group = listeners.get(message)
            if (group) group.add(latch)
            else listeners.set(message, new Set([latch]))
          }
          return latch
        }),
        (latch) =>
          Effect.sync(() => {
            for (const message of messages) {
              const group = listeners.get(message)
              group?.delete(latch)
              if (group?.size === 0) listeners.delete(message)
            }
          }),
      ),
      (latch) =>
        Effect.andThen(
          latch.await,
          Effect.sync(() => {
            latch.closeUnsafe()
          }),
        ),
    )

  return {
    hint,
    hints: (kinds: readonly Command['kind'][]) =>
      subscribed(kinds.map((kind) => `${KIND}${kind}`)),
    listen: (topic: string) => subscribed([`${TOPIC}${topic}`]),
  }
}
