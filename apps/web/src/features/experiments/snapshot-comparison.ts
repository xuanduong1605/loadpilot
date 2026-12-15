export type Snapshot = {
  id: string;
  sha256: string;
  createdAt: string;
  inputs: {
    mode?: string;
    target: { id: string; name: string; revision: number; baseUrl: string; environment: string; namespace: string; deployment: string; container: string };
    scenario: { script: { scenarioId: string; name: string; version: number; sha256: string } };
    loadUnit: string; executor?: string; measurementRate?: number;
    measurementSeconds?: number;
    settings: Record<string, number>;
    executionBounds?: Record<string, number | null>;
    loadProfile?: { mode: string; shape: string; stages?: { durationSeconds: number; targetRate: number }[]; startRate: number | null; measurementSeconds: number };
    sloPolicy?: { latencyPercentile: string; latencyThresholdMs: number; maximumErrorRatio: number; resourceConditions?: { metric: string; threshold: number }[]; throughputKind?: string | null; minimumThroughputRps?: number | null };
  };
};

export type ComparisonRow = [string, (snapshot: Snapshot) => string, { comparable?: boolean; mono?: boolean }?];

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

export function evaluateRows(rows: ComparisonRow[], snapshots: [Snapshot | null, Snapshot | null]) {
  return rows.map(([label, read, opts]) => {
    const left = snapshots[0] ? read(snapshots[0]) : '—';
    const right = snapshots[1] ? read(snapshots[1]) : '—';
    const changed = Boolean(snapshots[0] && snapshots[1] && opts?.comparable !== false && left !== right);
    return { label, left, right, changed, mono: Boolean(opts?.mono) };
  });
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
