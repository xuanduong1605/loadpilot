import { useEffect, useId, useRef, useState } from 'react';
import type { ResourcePoint } from './resources';
import styles from './system-detail.module.css';

function niceCeiling(rawMax: number): number {
  const target = Math.max(rawMax * 1.15, 3);
  const rawStep = target / 3;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  const stepFactor = normalized <= 1 ? 1 : normalized <= 1.5 ? 1.5 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10;
  return stepFactor * magnitude * 3;
}

export function ResourceChart({ history, metric }: { history: ResourcePoint[]; metric: 'cpuMillicores' | 'memoryBytes' }) {
  const id = useId();
  const gradId = useId();
  const frame = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(840);

  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const resize = () => setWidth(Math.max(240, element.clientWidth));
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const divisor = metric === 'memoryBytes' ? 1048576 : 1;
  const unit = metric === 'memoryBytes' ? 'MiB' : 'mCPU';
  const values = history.map(point => point[metric] === null ? null : point[metric]! / divisor);

  if (!values.some(value => value !== null)) {
    return (
      <div ref={frame} className={styles.chartEmpty}>
        <span className={styles.chartEmptyMark} aria-hidden="true">↗</span>
        <strong>{history.length ? 'No valid resource samples' : 'No observations yet'}</strong>
        <p>{history.length ? 'Missing or invalid metrics stay unavailable.' : 'Click Refresh to sample live usage.'}</p>
      </div>
    );
  }

  const maximum = niceCeiling(Math.max(...values.filter((value): value is number => value !== null), 1));
  const first = Date.parse(history[0].collectedAt);
  const last = Date.parse(history.at(-1)!.collectedAt);
  const singleInstant = last === first;
  const subSecond = !singleInstant && last - first < 1000;
  const singleValue = values.filter((v): v is number => v !== null).length === 1
    ? values.find((v): v is number => v !== null) ?? null
    : null;
  const height = width < 500 ? 220 : 240;
  const left = width < 500 ? 44 : 62;
  const right = width - 14;
  const bottom = height - 40;
  const x = (index: number) => last === first ? (left + right) / 2 : left + (Date.parse(history[index].collectedAt) - first) / (last - first) * (right - left);
  const y = (value: number) => bottom - value / maximum * (bottom - 28);

  const segments: string[] = [];
  const areaPaths: string[] = [];
  let current = '';
  let areaCoords: { x: number; y: number }[] = [];

  values.forEach((value, index) => {
    if (value === null) {
      if (current) segments.push(current);
      if (areaCoords.length >= 2) {
        areaPaths.push(`M${areaCoords[0].x},${bottom} ${areaCoords.map(pt => `L${pt.x},${pt.y}`).join(' ')} L${areaCoords[areaCoords.length - 1].x},${bottom} Z`);
      }
      current = '';
      areaCoords = [];
    } else {
      const px = x(index);
      const py = y(value);
      current += `${current ? ' L' : 'M'}${px},${py}`;
      areaCoords.push({ x: px, y: py });
    }
  });
  if (current) segments.push(current);
  if (areaCoords.length >= 2) {
    areaPaths.push(`M${areaCoords[0].x},${bottom} ${areaCoords.map(pt => `L${pt.x},${pt.y}`).join(' ')} L${areaCoords[areaCoords.length - 1].x},${bottom} Z`);
  }

  const format = (value: number) => new Intl.NumberFormat(undefined, { maximumFractionDigits: value >= 100 ? 0 : 1 }).format(value);
  const time = (value: string) => new Date(value).toLocaleTimeString([], {
    timeZone: 'UTC', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    fractionalSecondDigits: subSecond ? 3 : undefined,
  });

  return (
    <div ref={frame} className={styles.chart}>
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-labelledby={id}>
        <title id={id}>{metric === 'memoryBytes' ? 'Memory' : 'CPU'} usage in {unit}; {history.length} observation{history.length === 1 ? '' : 's'} collected this visit</title>
        <defs>
          <linearGradient id={gradId} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="var(--primary)" stopOpacity="0.28" />
            <stop offset="100%" stopColor="var(--primary)" stopOpacity="0.02" />
          </linearGradient>
        </defs>
        {[0, 1, 2, 3].map(index => {
          const value = maximum * index / 3;
          return (
            <g key={index}>
              <line x1={left} x2={right} y1={y(value)} y2={y(value)} className={styles.chartGrid} />
              <text x={left - 10} y={y(value) + 4} textAnchor="end" className={styles.chartLabel}>{format(value)}</text>
            </g>
          );
        })}
        {singleValue !== null && singleInstant && (
          <line x1={left} x2={right} y1={y(singleValue)} y2={y(singleValue)} stroke="var(--primary)" strokeOpacity="0.35" strokeWidth="1.25" strokeDasharray="4 4" />
        )}
        {areaPaths.map((area, index) => <path key={`area-${index}`} d={area} fill={`url(#${gradId})`} />)}
        {segments.map((path, index) => <path key={`line-${index}`} d={path} fill="none" className={styles.chartLine} />)}
        {values.map((value, index) => value === null ? null : (
          <circle key={history[index].collectedAt} cx={x(index)} cy={y(value)} r="3.5" className={styles.chartDot}>
            <title>{time(history[index].collectedAt)} UTC: {format(value)} {unit}</title>
          </circle>
        ))}
        <text x={singleInstant ? (left + right) / 2 : left} y={height - 12} textAnchor={singleInstant ? 'middle' : 'start'} className={styles.chartLabel}>{time(history[0].collectedAt)} UTC</text>
        {!singleInstant && <text x={right} y={height - 12} textAnchor="end" className={styles.chartLabel}>{time(history.at(-1)!.collectedAt)} UTC</text>}
      </svg>
    </div>
  );
}
