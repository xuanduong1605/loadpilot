/** Loads whose valid trials disagree. The search decides them by majority, so they must stay visible. */
export function mixedLoads(trials: { requestedRate: number; outcome: string }[]): string | null {
  const counts = new Map<number, { pass: number; fail: number }>();
  for (const { requestedRate, outcome } of trials) {
    const count = counts.get(requestedRate) ?? { pass: 0, fail: 0 };
    if (outcome === 'PASS') count.pass++;
    if (outcome === 'FAIL') count.fail++;
    counts.set(requestedRate, count);
  }
  const mixed = [...counts].filter(([, { pass, fail }]) => pass && fail).sort(([a], [b]) => a - b);
  return mixed.length ? mixed.map(([rate, { pass, fail }]) => `${rate} iter/s (${pass} pass, ${fail} fail)`).join(', ') : null;
}

export const SEARCH_METHODS = {
  ADAPTIVE: 'Adaptive search (fewest trials)',
  STOPPING_SWEEP: 'Sweep up, stop at the first failing load',
  FULL_SWEEP: 'Full sweep of every load',
} as const;

export type SearchMethod = keyof typeof SEARCH_METHODS;

/** Trials a full sweep needs: every level once per matching result, up to a full tie-break on each. */
export function sweepTrialRange(minimum: number, maximum: number, step: number, matching: number): { least: number; most: number } {
  const levels = Math.ceil((maximum - minimum) / step) + 1;
  return { least: levels * matching, most: levels * (2 * matching - 1) };
}
