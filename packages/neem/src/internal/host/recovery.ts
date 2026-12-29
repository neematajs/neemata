import type { NeemMode, NeemRecoveryConfig } from '../../shared/types.ts'

export type RecoveryPolicy = {
  attempts: number
  delayMs: number
  factor: number
  maxDelayMs: number
  stableAfterMs: number
}

export type RecoveryOptions = Partial<RecoveryPolicy>

/**
 * `config` applies to production only: a development runtime is restarted by
 * the next edit anyway. `options` come from the host's owner and win.
 */
export function createRecoveryPolicy(
  mode: NeemMode,
  config: NeemRecoveryConfig = {},
  options: RecoveryOptions = {},
): RecoveryPolicy {
  const defaults =
    mode === 'production'
      ? {
          // Waits about a minute in total, so a dependency's restart or
          // failover does not take the whole server down.
          attempts: config.attempts ?? 6,
          delayMs: config.delay ?? 1_000,
          factor: 2,
          maxDelayMs: config.maxDelay ?? 30_000,
          stableAfterMs: config.stableAfter ?? 60_000,
        }
      : { attempts: 0, delayMs: 0, factor: 1, maxDelayMs: 0, stableAfterMs: 0 }

  return {
    attempts: nonNegativeInteger(options.attempts, defaults.attempts),
    delayMs: nonNegativeInteger(options.delayMs, defaults.delayMs),
    factor: positiveNumber(options.factor, defaults.factor),
    maxDelayMs: nonNegativeInteger(options.maxDelayMs, defaults.maxDelayMs),
    stableAfterMs: nonNegativeInteger(
      options.stableAfterMs,
      defaults.stableAfterMs,
    ),
  }
}

export function getRecoveryDelay(
  policy: RecoveryPolicy,
  attempt: number,
): number {
  const delay = policy.delayMs * policy.factor ** Math.max(0, attempt - 1)
  return Math.min(delay, policy.maxDelayMs)
}

/** The restarts one runtime or worker may spend; see `NeemRecoveryConfig`. */
export class RecoveryBudget {
  private readonly policy: RecoveryPolicy
  /** Monotonic milliseconds. */
  private readonly now: () => number
  private spent = 0
  private readyAt = 0

  constructor(policy: RecoveryPolicy, now: () => number) {
    this.policy = policy
    this.now = now
  }

  get exhausted(): boolean {
    return this.spent >= this.policy.attempts
  }

  markReady(): void {
    this.readyAt = this.now()
  }

  /**
   * Restores the attempts on a failure after a stable time. Whoever keeps
   * failing soon after it becomes ready goes on spending the same ones, or its
   * crash loop would never end.
   */
  markFailed(): void {
    if (this.now() - this.readyAt >= this.policy.stableAfterMs) this.spent = 0
  }

  /** Spends one attempt. */
  spend(): { delayMs: number; label: string } {
    this.spent++
    return {
      delayMs: getRecoveryDelay(this.policy, this.spent),
      label: `${this.spent}/${this.policy.attempts}`,
    }
  }
}

function nonNegativeInteger(
  value: number | undefined,
  fallback: number,
): number {
  if (value === undefined) return fallback
  if (!Number.isFinite(value) || value < 0) return fallback
  return Math.floor(value)
}

function positiveNumber(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isFinite(value) || value <= 0) return fallback
  return value
}
