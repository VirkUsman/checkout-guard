export interface BackoffOptions {
  baseMs: number;
  capMs: number;
}

/**
 * Delay before retry number `attempt` (1 for the first retry): the exponential
 * ceiling min(cap, base * 2^(attempt-1)), then "equal jitter", half of it fixed
 * and half random. The fixed half keeps a floor under the spacing, the random
 * half stops a burst of failed deliveries from retrying in step.
 * `random` is injectable so tests can pin it.
 */
export function backoffMs(attempt: number, opts: BackoffOptions, random: () => number = Math.random): number {
  const ceiling = Math.min(opts.capMs, opts.baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.floor(ceiling / 2 + random() * (ceiling / 2));
}
