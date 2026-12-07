import * as Formatter from 'effect/Formatter'

import type { StoredError } from './model.ts'
import { errorLike, storedError } from './model.ts'

// Apart from the model, which the inspector entry loads and a browser with
// it: this needs a package.

/** What a failure said, when it does not read as an error with a message. */
function said(error: unknown): string {
  if (typeof error === 'string') return error
  // `formatJson` throws where a getter or a `toJSON` of the value does, and
  // a failure that cannot be recorded is a command delivered again instead
  // of a run that failed.
  try {
    return Formatter.formatJson(error)
  } catch {
    return Formatter.format(error)
  }
}

/**
 * What a handler or a body failed with, as it is stored: an error with its
 * fields, and anything else said whole. A tagged error says what happened
 * in its fields and has no message, so it is said whole too.
 */
export function storedFailure(error: unknown): StoredError {
  if (!errorLike(error)) return { message: said(error) }
  const stored = storedError(error)
  return stored.message === '' ? { ...stored, message: said(error) } : stored
}
