import { useId } from 'react';
import styles from '../../components/console-ui.module.css';

export type TelemetryPoint = { at: string; requested: number | null; actual: number | null };

function niceCeiling(rawMax: number, steps: number): number {
  const target = Math.max(rawMax * 1.15, steps);
  const rawStep = target / steps;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  const stepFactor = normalized <= 1 ? 1 : normalized <= 1.5 ? 1.5 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10;
  return stepFactor * magnitude * steps;
}

export function TelemetryChart({ points, unit, requestedLabel = 'Requested', actualLabel = 'Achieved', emptyMessage = 'No current observations' }: {
  points: TelemetryPoint[];
  unit: string;
  requestedLabel?: string | null;
  actualLabel?: string;
  emptyMessage?: string;
}) {
  const gradId = useId();
  const valid = points.some(point => point.actual !== null || point.requested !== null);
  const values = points.flatMap(point => [point.requested, point.actual]).filter((value): value is number => value !== null && Number.isFinite(value) && value >= 0);
  const max = niceCeiling(Math.max(1, ...values), 2);
  const first = points.length ? Date.parse(points[0].at) : 0;
  const last = points.length ? Date.parse(points[points.length - 1].at) : 0;
  const x = (index: number) => last > first ? 48 + (Date.parse(points[index].at) - first) * 490 / (last - first) : 293;
  const y = (value: number) => 160 - value / max * 135;
  const path = (key: 'requested' | 'actual') => points.map((point, index) => point[key] == null ? '' : `${index && points[index - 1][key] !== null ? 'L' : 'M'}${x(index)},${y(point[key]!)}`).join(' ');
  const time = (at: string) => new Date(at).toISOString().slice(11, 19);

  const actualCoords = points
    .map((point, index) => point.actual !== null ? { x: x(index), y: y(point.actual) } : null)
    .filter((pt): pt is { x: number; y: number } => pt !== null);
  const areaPath = actualCoords.length >= 2
    ? `M${actualCoords[0].x},160 ${actualCoords.map(pt => `L${pt.x},${pt.y}`).join(' ')} L${actualCoords[actualCoords.length - 1].x},160 Z`
    : '';
  const latestActual = [...points].reverse().find(point => point.actual !== null)?.actual;

  return (
    <figure className={styles.chart}>
      {!valid ? (
        <p className={styles.chartEmpty}>{emptyMessage}</p>
      ) : (
        <>
          <figcaption>
            <span className={styles.legendGroup}>
              {requestedLabel && <span className={styles.legend}>{requestedLabel}</span>}
              <span className={styles.legend} data-series="actual">{actualLabel}</span>
            </span>
            <span>
              {latestActual != null && <strong>{latestActual.toLocaleString('en', { maximumFractionDigits: 2 })} </strong>}
              {unit} · UTC
            </span>
          </figcaption>
          <svg className={styles.plot} viewBox="0 0 560 190" role="img"
            aria-label={`${requestedLabel ? `${requestedLabel} and ` : ''}${actualLabel}, ${unit}. ${points.length} observations`}>
            <defs>
              <linearGradient id={gradId} x1="0" x2="0" y1="0" y2="1">
                <stop offset="0%" stopColor="var(--success)" stopOpacity="0.28" />
                <stop offset="100%" stopColor="var(--success)" stopOpacity="0.02" />
              </linearGradient>
            </defs>
            {[0, 0.5, 1].map(ratio => (
              <g key={ratio}>
                <line x1="48" x2="538" y1={y(max * ratio)} y2={y(max * ratio)}
                  stroke={ratio === 0 ? 'var(--line-control)' : 'var(--line-subtle)'} strokeDasharray={ratio > 0 ? '3 3' : undefined} />
                <text x="40" y={y(max * ratio) + 4} textAnchor="end" fill="var(--muted)" fontSize="11" fontFamily="var(--mono)">
                  {(max * ratio).toLocaleString('en', { maximumFractionDigits: 1 })}
                </text>
              </g>
            ))}
            {areaPath && <path d={areaPath} fill={`url(#${gradId})`} />}
            {(['requested', 'actual'] as const).map(key => (
              <g key={key}>
                <path d={path(key)} fill="none" stroke={key === 'actual' ? 'var(--success)' : 'var(--primary)'}
                  strokeWidth={key === 'actual' ? '2.25' : '1.75'} strokeDasharray={key === 'requested' ? '5 4' : undefined} />
                {points.map((point, index) => point[key] !== null && (
                  <circle key={index} cx={x(index)} cy={y(point[key]!)} r={key === 'actual' ? '3' : '2.25'}
                    fill={key === 'actual' ? 'var(--success)' : 'var(--primary)'} />
                ))}
              </g>
            ))}
            <text x={last > first ? 48 : 293} y="185" textAnchor={last > first ? 'start' : 'middle'} fill="var(--muted)" fontSize="11" fontFamily="var(--mono)">
              {time(points[0].at)} UTC
            </text>
            {last > first && (
              <text x="538" y="185" textAnchor="end" fill="var(--muted)" fontSize="11" fontFamily="var(--mono)">
                {time(points[points.length - 1].at)} UTC
              </text>
            )}
          </svg>
        </>
      )}
    </figure>
  );
}
