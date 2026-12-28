'use client';

import { useEffect, useRef, useState } from 'react';
import { ChartMark } from '../../components/chart-mark';
import styles from '../../components/console-ui.module.css';
import { axisTicks } from './live-view';

export type TelemetryPoint = { at: string; requested: number | null; actual: number | null };

const HEIGHT = 132;
const LEFT = 48;
const RIGHT = 14;
const TOP = 22;
const BASE = 102;
/** Longer silences are drawn as a gap, because nothing was measured there. */
const GAP_MS = 30_000;

const clock = (at: number) => new Date(at).toISOString().slice(11, 19);
const format = (value: number) => value.toLocaleString('en', { maximumFractionDigits: 2 });

export function TelemetryChart({ points, unit, requestedLabel, actualLabel = 'Achieved', emptyMessage = 'No data yet', showLatest = true, limit, warmupFrom, warmupUntil }: {
  points: TelemetryPoint[];
  unit: string;
  /** Off when the value is already shown above the chart. */
  showLatest?: boolean;
  requestedLabel?: string | null;
  actualLabel?: string;
  emptyMessage?: string;
  limit?: { value: number; label: string } | null;
  warmupFrom?: number | null;
  warmupUntil?: number | null;
}) {
  const figure = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(560);
  useEffect(() => {
    const element = figure.current;
    if (!element) return;
    const measure = () => {
      const style = getComputedStyle(element);
      const inner = element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      if (inner > 0) setWidth(Math.round(inner));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const usable = (value: number | null): value is number => value !== null && Number.isFinite(value) && value >= 0;
  const drawn = points.filter(point => usable(point.actual) || usable(point.requested)).map(point => ({ ...point, time: Date.parse(point.at) }));
  const values = drawn.flatMap(point => [point.requested, point.actual]).filter(usable);
  const actuals = drawn.filter(point => usable(point.actual));
  const latest = actuals.at(-1)?.actual;
  const ticks = axisTicks(Math.max(0, limit?.value ?? 0, ...values));
  const top = ticks[ticks.length - 1];
  const last = drawn.at(-1)?.time ?? 0;
  const first = drawn.length ? Math.min(drawn[0].time, warmupFrom ?? Infinity) : 0;
  const right = width - RIGHT;
  const x = (at: number) => last > first ? LEFT + (at - first) * (right - LEFT) / (last - first) : (LEFT + right) / 2;
  const y = (value: number) => BASE - value / top * (BASE - TOP);
  const line = (key: 'requested' | 'actual') => {
    let previous: number | null = null;
    return drawn.map(point => {
      const value = point[key];
      if (!usable(value)) { previous = null; return ''; }
      const command = previous !== null && point.time - previous <= GAP_MS ? 'L' : 'M';
      previous = point.time;
      return `${command}${x(point.time).toFixed(1)},${y(value).toFixed(1)}`;
    }).join(' ');
  };
  const isolated = (key: 'requested' | 'actual') => drawn.filter((point, index) => {
    if (!usable(point[key])) return false;
    const joined = (other?: typeof point) => other && usable(other[key]) && Math.abs(other.time - point.time) <= GAP_MS;
    return !joined(drawn[index - 1]) && !joined(drawn[index + 1]);
  });
  // Dense series drop their marks, but a point with no line on either side always keeps one.
  const marked = actuals.length <= 40 ? actuals : isolated('actual');
  const over = limit ? actuals.filter(point => point.actual! > limit.value) : [];
  const warmupEnd = warmupFrom != null && warmupUntil != null ? Math.min(warmupUntil, last) : null;
  const warmupWidth = warmupEnd != null && last > first ? x(warmupEnd) - x(Math.max(warmupFrom!, first)) : 0;
  const summary = [
    `${actualLabel}, ${unit}.`,
    latest != null ? `Latest ${format(latest)}.` : '',
    limit ? `${limit.label}, exceeded in ${over.length} of ${actuals.length} samples.` : `${actuals.length} samples.`,
  ].filter(Boolean).join(' ');

  return (
    <figure className={styles.chart} ref={figure}>
      {!drawn.length ? (
        <p className={styles.chartEmpty}>{emptyMessage}</p>
      ) : (
        <>
          <figcaption>
            <span className={styles.legendGroup}>
              {(requestedLabel || limit) && <span className={styles.legend} data-series="actual">{actualLabel}</span>}
              {requestedLabel && <span className={styles.legend} data-series="requested">{requestedLabel}</span>}
              {limit && <span className={styles.legend} data-series="limit">{limit.label}</span>}
            </span>
            {showLatest && (
            <span>
              {latest != null && <strong>{format(latest)} </strong>}
              {unit}
            </span>
            )}
          </figcaption>
          <svg className={styles.plot} viewBox={`0 0 ${width} ${HEIGHT}`} role="img" aria-label={summary}>
            {warmupWidth > 1 && (
              <g>
                <rect x={x(Math.max(warmupFrom!, first))} y={TOP} width={warmupWidth} height={BASE - TOP} className={styles.warmupBand} />
                {warmupWidth > 60 && (
                  <text x={x(Math.max(warmupFrom!, first)) + 6} y={TOP - 7} className={styles.axisText}>Warm-up</text>
                )}
              </g>
            )}
            {ticks.map(tick => (
              <g key={tick}>
                <line x1={LEFT} x2={right} y1={y(tick)} y2={y(tick)}
                  stroke={tick === 0 ? 'var(--line-control)' : 'var(--line-subtle)'} strokeDasharray={tick > 0 ? '3 3' : undefined} />
                <text x={LEFT - 8} y={y(tick) + 4} textAnchor="end" className={styles.axisText}>{format(tick)}</text>
              </g>
            ))}
            {limit && <line x1={LEFT} x2={right} y1={y(limit.value)} y2={y(limit.value)} className={styles.limitLine} />}
            {requestedLabel && <path d={line('requested')} className={styles.requestedLine} />}
            {requestedLabel && isolated('requested').map(point => (
              <ChartMark key={point.at} x={x(point.time)} y={y(point.requested!)} className={styles.requestedPoint} />
            ))}
            <path d={line('actual')} className={styles.actualLine} />
            {marked.map(point => (
              <ChartMark key={point.at} x={x(point.time)} y={y(point.actual!)} className={styles.actualPoint} />
            ))}
            {over.map(point => (
              <ChartMark key={point.at} x={x(point.time)} y={y(point.actual!)} size={6} className={styles.overPoint} />
            ))}
            <text x={last > first ? LEFT : (LEFT + right) / 2} y={HEIGHT - 8} textAnchor={last > first ? 'start' : 'middle'} className={styles.axisText}>
              {clock(first)}{last > first ? '' : ' UTC'}
            </text>
            {last > first && <text x={right} y={HEIGHT - 8} textAnchor="end" className={styles.axisText}>{clock(last)} UTC</text>}
          </svg>
        </>
      )}
    </figure>
  );
}
