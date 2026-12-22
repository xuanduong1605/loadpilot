import { formatClock, type RunProgress } from './live-view';
import runStyles from './run-monitor.module.css';

const PHASE: Record<RunProgress['phase'], { label: string; note: string }> = {
  waiting: { label: 'Waiting for the worker', note: 'The clock starts when the worker is seen running.' },
  warmup: { label: 'Warming up', note: 'Warm-up is not counted toward the SLO verdict.' },
  measuring: { label: 'Measuring', note: 'The SLO verdict is evaluated after the run.' },
  finishing: { label: 'Finishing', note: 'Planned time is over. Waiting for the worker to finish.' },
  stopping: { label: 'Stopping', note: 'Waiting for the worker to stop.' },
};

export function RunTimeline({ progress, warmupSeconds, unconfirmed }: {
  progress: RunProgress;
  warmupSeconds: number;
  unconfirmed: boolean;
}) {
  const { phase, elapsedSeconds, totalSeconds, remainingSeconds } = progress;
  const percent = totalSeconds && elapsedSeconds != null ? Math.min(100, elapsedSeconds / totalSeconds * 100) : 0;
  const running = phase === 'warmup' || phase === 'measuring';
  const clock = elapsedSeconds == null
    ? totalSeconds != null ? `Planned ${formatClock(totalSeconds)}` : null
    : totalSeconds != null
      ? `${formatClock(Math.min(elapsedSeconds, totalSeconds))} of ${formatClock(totalSeconds)}`
      : `${formatClock(elapsedSeconds)} elapsed`;

  return (
    <section className={runStyles.timeline} aria-label="Run progress">
      <div className={runStyles.timelineHead}>
        <strong>{PHASE[phase].label}</strong>
        <span className={runStyles.timelineClock}>
          {clock}
          {running && remainingSeconds != null && <span> · about {formatClock(remainingSeconds)} left</span>}
        </span>
      </div>
      {totalSeconds != null && (
        <div
          className={runStyles.timelineTrack}
          role="progressbar"
          aria-label="Planned run time"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(percent)}
          aria-valuetext={`${PHASE[phase].label}${clock ? `, ${clock}` : ''}`}
        >
          <span className={runStyles.timelineFill} data-phase={phase} style={{ width: `${percent}%` }} />
          {warmupSeconds > 0 && <span className={runStyles.timelineMark} style={{ insetInlineStart: `${warmupSeconds / totalSeconds * 100}%` }} />}
        </div>
      )}
      <p className={runStyles.cardNote}>
        {unconfirmed ? 'Worker status is not confirmed, so this timing is an estimate.' : PHASE[phase].note}
        {!unconfirmed && phase === 'measuring' && warmupSeconds > 0 && ` Warm-up ended at ${formatClock(warmupSeconds)}.`}
      </p>
    </section>
  );
}
