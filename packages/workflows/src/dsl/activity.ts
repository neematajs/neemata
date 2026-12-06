import type { DurationString, RetryPolicy } from '../model.ts'
import type { Boundary, EffectSchema } from './codec.ts'
import type { Labels } from './declaration.ts'
import { boundary } from './codec.ts'

declare const types: unique symbol

export type ActivityOptions<Input, Output> = Labels & {
  readonly input: EffectSchema<Input>
  readonly output: EffectSchema<Output>
  /** Applies to every attempt of the activity; a call may replace it. */
  readonly retry?: RetryPolicy
  /** Limits one attempt. */
  readonly timeout?: DurationString
}

/**
 * A step private to one workflow, declared in its contract under a key:
 * schemas, policies and labels. Its handler is the workflow
 * implementation's. In a static workflow it runs as an activity of its run;
 * in a dynamic one, as a run of a task of its own, pinned with the workflow.
 */
export type Activity<Input = any, Output = any> = Labels & {
  readonly kind: 'activity'
  readonly input: EffectSchema<Input>
  readonly output: EffectSchema<Output>
  readonly retry?: RetryPolicy
  readonly timeout?: DurationString
  /** Type-only. */
  readonly [types]?: (input: Input) => Output
}

export type AnyActivity = Activity<any, any>

/** The activities of a contract, by key. */
export type Activities = Readonly<Record<string, AnyActivity>>

export type ActivityInput<A> = A extends Activity<infer I, any> ? I : never
export type ActivityOutput<A> = A extends Activity<any, infer O> ? O : never

function make<Input, Output>(
  options: ActivityOptions<Input, Output>,
): Activity<Input, Output> {
  return Object.freeze({ ...options, kind: 'activity' as const })
}

/** Declares an activity: what a workflow's contract lists under a key. */
export const Activity = Object.freeze({ make })

/** An activity with its boundaries, as a workflow lowers it. */
export function activityBoundaries(activity: AnyActivity, label: string) {
  return {
    input: boundary(
      activity.input,
      `activity input [${label}]`,
    ) as Boundary<unknown>,
    output: boundary(
      activity.output,
      `activity output [${label}]`,
    ) as Boundary<unknown>,
  }
}

// Names cross JSON, jsonb, schema libraries and user code, where handling of
// reserved keys such as `__proto__` is outside our control.
const reservedNames = new Set(['__proto__', 'constructor', 'prototype'])
const keyPattern = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/

/**
 * Refuses a key that cannot name a step or an operation, or that the body's
 * handles already use for something of their own.
 */
export function assertKeys(
  workflow: string,
  keys: Iterable<string>,
  reserved: ReadonlySet<string>,
) {
  const seen = new Set<string>()
  for (const key of keys) {
    if (!keyPattern.test(key) || reservedNames.has(key)) {
      throw new Error(`Workflow [${workflow}] has an invalid key [${key}]`)
    }
    if (reserved.has(key)) {
      throw new Error(
        `Workflow [${workflow}] cannot use the key [${key}]: it is reserved`,
      )
    }
    if (seen.has(key)) {
      throw new Error(
        `Workflow [${workflow}] uses the key [${key}] for an activity and for a target`,
      )
    }
    seen.add(key)
  }
}
