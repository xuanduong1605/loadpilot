export type Snapshot = {
  id: string;
  sha256: string;
  createdAt: string;
  displayName?: string | null;
  inputs: {
    displayName?: string | null;
    mode?: string;
    target: { id: string; name: string; revision: number; baseUrl: string; environment: string; namespace: string; deployment: string; container: string };
    scenario: { script: { scenarioId: string; name: string; version: number; sha256: string; source?: string } };
    loadUnit: string; executor?: string; measurementRate?: number;
    measurementSeconds?: number;
    settings: Record<string, number>;
    executionBounds?: Record<string, number | null>;
    loadProfile?: { mode: string; shape: string; stages?: { durationSeconds: number; targetRate: number }[]; startRate: number | null; measurementSeconds: number };
    sloPolicy?: { latencyPercentile: string; latencyThresholdMs: number; maximumErrorRatio: number; resourceConditions?: { metric: string; threshold: number }[]; throughputKind?: string | null; minimumThroughputRps?: number | null };
  };
};

export type ComparisonRow = [string, (snapshot: Snapshot) => string, { comparable?: boolean; mono?: boolean; title?: (snapshot: Snapshot) => string | undefined }?];

export const identityRows: ComparisonRow[] = [
  ['Service ID', item => item.inputs.target.id, { mono: true }],
  ['Endpoint', item => item.inputs.target.baseUrl, { mono: true }],
  ['Target revision', item => String(item.inputs.target.revision)],
  ['Environment', item => item.inputs.target.environment],
  ['Script ID', item => item.inputs.scenario.script.scenarioId, { mono: true }],
  ['Script version', item => 'v' + item.inputs.scenario.script.version],
  ['Script SHA-256', item => item.inputs.scenario.script.sha256, { mono: true }],
];

export const policyRows: ComparisonRow[] = [
  ['Executor', item => item.inputs.executor ?? '—'],
  ['Start rate (iterations/s)', item => String(item.inputs.loadProfile?.startRate ?? '—')],
  ['Measurement rate (iterations/s)', item => String(item.inputs.measurementRate ?? '—')],
  ['Load stages', item => item.inputs.loadProfile?.stages?.map(stage =>
    stage.durationSeconds + ' s to ' + stage.targetRate + ' iterations/s').join(', ') || '—'],
  ['Resource SLOs', item => item.inputs.sloPolicy?.resourceConditions?.map(condition =>
    (condition.metric === 'CPU_USAGE_MILLICORES' ? 'CPU ≤ ' + condition.threshold + ' mCPU'
      : 'Memory ≤ ' + condition.threshold + ' MiB')).sort().join(', ') || 'Not configured'],
  ['Repetitions', item => String(item.inputs.settings.repetitions ?? '—')],
  ['Maximum runs', item => String(item.inputs.settings.maximumRuns ?? '—')],
  ['Total budget (s)', item => String(item.inputs.settings.totalBudgetSeconds ?? '—')],
  ['Workers', item => String(item.inputs.executionBounds?.workerCount ?? '—')],
  ['Precision (iterations/s)', item => String(item.inputs.executionBounds?.precisionIterationsPerSecond ?? '—')],
  ['Request timeout (ms)', item => String(item.inputs.executionBounds?.requestTimeoutMs ?? '—')],
  ['Startup timeout (s)', item => String(item.inputs.executionBounds?.startupTimeoutSeconds ?? '—')],
  ['Graceful stop (s)', item => String(item.inputs.executionBounds?.gracefulStopSeconds ?? '—')],
  ['Maximum attempts', item => String(item.inputs.executionBounds?.maximumAttemptsPerRun ?? '—')],
];

export type EvaluatedRow = {
  label: string;
  left: string;
  right: string;
  leftTitle?: string;
  rightTitle?: string;
  changed: boolean;
  mono: boolean;
};

export function evaluateRows(rows: ComparisonRow[], snapshots: [Snapshot | null, Snapshot | null]): EvaluatedRow[] {
  return rows.map(([label, read, opts]) => {
    const left = snapshots[0] ? read(snapshots[0]) : '—';
    const right = snapshots[1] ? read(snapshots[1]) : '—';
    const changed = Boolean(snapshots[0] && snapshots[1] && opts?.comparable !== false && left !== right);
    return {
      label,
      left,
      right,
      leftTitle: snapshots[0] ? opts?.title?.(snapshots[0]) : undefined,
      rightTitle: snapshots[1] ? opts?.title?.(snapshots[1]) : undefined,
      changed,
      mono: Boolean(opts?.mono),
    };
  });
}

function slugPart(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

/** Build a human-readable reproducible export filename for a finalized snapshot. */
export function snapshotExportFilename(snapshot: Snapshot, role?: 'baseline' | 'candidate'): string {
  const service = slugPart(snapshot.inputs.target.name) || 'service';
  const script = slugPart(snapshot.inputs.scenario.script.name) || 'script';
  const version = `v${snapshot.inputs.scenario.script.version}`;
  const prefix = role ? `${role}-` : '';
  return `loadpilot-${prefix}${service}-${script}-${version}.json`;
}

/** Compact UTC timestamp ("21 Dec 07:45 UTC") that avoids clipping inside snapshot dropdowns. */
export function compactUtcOptionTime(value: string): string {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return value;
  const date = new Date(time);
  const parts = new Intl.DateTimeFormat('en-GB', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'UTC',
  }).formatToParts(date);
  const pick = (type: string) => parts.find(p => p.type === type)?.value ?? '';
  return `${pick('day')} ${pick('month')} ${pick('hour')}:${pick('minute')} UTC`;
}

/** Show the changed span in linear time, even for a long single-line script. */
export function changedScriptLines(before: string, after: string) {
  if (before === after) return 'Same script content';
  const left = before.split('\n');
  const right = after.split('\n');
  let start = 0;
  while (start < left.length && left[start] === right[start]) start++;
  let end = 0;
  while (end < Math.min(left.length, right.length) - start && left.at(-1 - end) === right.at(-1 - end)) end++;
  return [
    ...left.slice(start, left.length - end).map((line, i) => '- ' + (start + i + 1) + '  ' + line),
    ...right.slice(start, right.length - end).map((line, i) => '+ ' + (start + i + 1) + '  ' + line),
  ].join('\n');
}
