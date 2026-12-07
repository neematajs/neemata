import * as Cause from 'effect/Cause'
import * as Formatter from 'effect/Formatter'

import type { StoredError } from './model.ts'
import { errorLike, storedError } from './model.ts'

// Apart from the model, which the inspector entry loads and a browser with
// it: this needs a package.

const UNREADABLE = 'A failure that could not be read'

/** A value as text, whatever reading it throws. */
function rendered(value: unknown): string {
  try {
    return Formatter.format(value)
  } catch {
    return UNREADABLE
  }
}

/**
 * A cause of more than one failure, a failure beside the defect of a
 * finalizer say, as it is stored: whole, as its rendering, since picking
 * one of them would lose the others. Rendering reads them, so it is guarded
 * as `storedFailure` is.
 */
export function storedCause(cause: Cause.Cause<unknown>): StoredError {
  let message = UNREADABLE
  try {
    message = Cause.pretty(cause)
  } catch {}
  return { name: 'WorkflowHandlerError', message }
}

/** What a failure said, when it does not read as an error with a message. */
function said(error: unknown): string {
  if (typeof error === 'string') return error
  try {
    return Formatter.formatJson(error)
  } catch {
    return rendered(error)
  }
}

/**
 * What a handler or a body failed with, as it is stored: an error with its
 * fields, and anything else said whole. A tagged error says what happened
 * in its fields and has no message, so it is said whole too.
 *
 * Reading a failure runs its code: a getter of its message, the `toString`
 * of its cause, its `toJSON`. Whatever of that throws, the failure is
 * stored all the same: one that cannot be recorded is a command delivered
 * again, instead of a run that failed.
 */
export function storedFailure(error: unknown): StoredError {
  try {
    if (!errorLike(error)) return { message: said(error) }
    const stored = storedError(error)
    return stored.message === '' ? { ...stored, message: said(error) } : stored
  } catch {
    return { message: rendered(error) }
  }
}
