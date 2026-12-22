/** Pure rules for what the run monitor may show while a run is active. Live samples never decide the SLO verdict. */

export type HttpSample = {
  windowFrom: string | null;
  windowUntil: string;
  requestCount: number | null;
  requestsPerSecond: number | null;
  p95LatencyMs: number | null;
  errorRatio: number | null;
};
export type LimitState = 'over' | 'within' | null;
export type RunPhase = 'waiting' | 'warmup' | 'measuring' | 'finishing' | 'stopping';

export const SAMPLE_FRESH_MS = 30_000;
const MAX_SAMPLES = 1000;

const time = (iso: string | null | undefined) => iso ? Date.parse(iso) : NaN;

/** Joins stored and live samples in time order, keeping one per window end. */
export function mergeSamples(current: HttpSample[], incoming: HttpSample[]): HttpSample[] {
  const byEnd = new Map<number, HttpSample>();
  for (const sample of [...current, ...incoming]) {
    const end = time(sample.windowUntil);
    if (Number.isFinite(end)) byEnd.set(end, sample);
  }
  return [...byEnd.entries()].sort(([a], [b]) => a - b).map(([, sample]) => sample).slice(-MAX_SAMPLES);
}

/** The most recent sample wins, whatever its source, so a stored one can never hide a newer live one. */
export function newestSample(...samples: (HttpSample | null | undefined)[]): HttpSample | undefined {
  return samples.reduce<HttpSample | undefined>((best, sample) =>
    sample && Number.isFinite(time(sample.windowUntil)) && (!best || time(sample.windowUntil) > time(best.windowUntil)) ? sample : best, undefined);
}

export function ageSeconds(iso: string | null | undefined, now: number): number | null {
  const at = time(iso);
  return Number.isFinite(at) ? Math.max(0, Math.round((now - at) / 1000)) : null;
}

/**
 * Only p95 is measured live. p99 is never below p95 and p90 never above it, so a p95 reading
 * can show a p99 limit is broken or a p90 limit is met, but not the reverse.
 */
export function latencyLimitState(p95: number | null | undefined, percentile: string, limitMs: number | null | undefined): LimitState {
  if (p95 == null || limitMs == null) return null;
  const over = p95 > limitMs;
  if (percentile === 'P95') return over ? 'over' : 'within';
  if (percentile === 'P99') return over ? 'over' : null;
  if (percentile === 'P90') return over ? null : 'within';
  return null;
}

export function limitState(value: number | null | undefined, limit: number | null | undefined): LimitState {
  if (value == null || limit == null) return null;
  return value > limit ? 'over' : 'within';
}

export type RunProgress = {
  phase: RunPhase;
  elapsedSeconds: number | null;
  totalSeconds: number | null;
  remainingSeconds: number | null;
};

export function runProgress({ status, startedAt, warmupSeconds, measurementSeconds, now }: {
  status: string;
  startedAt: string | null | undefined;
  warmupSeconds: number | null | undefined;
  measurementSeconds: number | null | undefined;
  now: number;
}): RunProgress {
  const totalSeconds = measurementSeconds != null && measurementSeconds > 0 ? (warmupSeconds ?? 0) + measurementSeconds : null;
  const elapsedSeconds = ageSeconds(startedAt, now);
  const remainingSeconds = totalSeconds != null && elapsedSeconds != null ? Math.max(0, totalSeconds - elapsedSeconds) : null;
  const phase: RunPhase = status === 'STOPPING' ? 'stopping'
    : elapsedSeconds == null ? 'waiting'
      : totalSeconds != null && elapsedSeconds >= totalSeconds ? 'finishing'
        : elapsedSeconds < (warmupSeconds ?? 0) ? 'warmup'
          : 'measuring';
  return { phase, elapsedSeconds, totalSeconds, remainingSeconds };
}

export function formatClock(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor(whole % 3600 / 60);
  const rest = String(whole % 60).padStart(2, '0');
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
}

/** Three to five evenly spaced round ticks that sit just above the data. */
export function axisTicks(highest: number): number[] {
  const top = Number.isFinite(highest) && highest > 0 ? highest * 1.05 : 1;
  const raw = top / 4;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].find(factor => factor * magnitude >= raw)! * magnitude;
  const count = Math.ceil(top / step - 1e-9);
  return Array.from({ length: count + 1 }, (_, index) => Number((index * step).toPrecision(12)));
}
