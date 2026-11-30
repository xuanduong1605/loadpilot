'use client';

import { Button, TextField } from '../../components/form-controls';
import { Icon } from '../../components/icon';
import styles from './settings.module.css';

export type LoadProfile = { mode: string; shape: string; startRate: number | null; measurementSeconds: number; stages: { durationSeconds: number; targetRate: number }[] };
export type ProfileValues = { mode: string; shape: string; startRate: string; measurementSeconds: string; stages: { durationSeconds: string; targetRate: string }[] };

export function profileValues(profile?: LoadProfile | null): ProfileValues {
  return profile ? {
    ...profile,
    startRate: profile.startRate === null ? '' : String(profile.startRate),
    measurementSeconds: String(profile.measurementSeconds),
    stages: profile.stages.map(stage => ({ durationSeconds: String(stage.durationSeconds), targetRate: String(stage.targetRate) })),
  } : { mode: '', shape: '', startRate: '', measurementSeconds: '', stages: [] };
}

export function encodeProfile(value: ProfileValues, durationSeconds: number): LoadProfile {
  const adaptive = value.mode === 'ADAPTIVE_LOAD';
  return {
    mode: value.mode,
    shape: value.shape,
    startRate: adaptive ? null : Number(value.startRate),
    measurementSeconds: Number(value.measurementSeconds),
    stages: adaptive ? []
      : value.shape === 'STEADY'
        ? [{ durationSeconds, targetRate: Number(value.startRate) }]
        : value.stages.map(stage => ({ durationSeconds: Number(stage.durationSeconds), targetRate: Number(stage.targetRate) })),
  };
}

export function LoadProfileEditor({ value, onChange, durationSeconds, onSyncDuration }: {
  value: ProfileValues;
  onChange: (value: ProfileValues) => void;
  durationSeconds?: number;
  onSyncDuration?: (seconds: number) => void;
}) {
  const single = value.mode === 'SINGLE_RUN';
  const stageSum = value.stages.reduce((sum, stage) => sum + (Number(stage.durationSeconds) > 0 ? Number(stage.durationSeconds) : 0), 0);
  const stageMismatch = single && value.shape && value.shape !== 'STEADY' && durationSeconds !== undefined && stageSum > 0 && stageSum !== durationSeconds;

  return (
    <div className={styles.sectionBlock}>
      <div className={styles.boundFields}>
        <div className={styles.selectField}>
          <label htmlFor="load-mode">Test mode</label>
          <select id="load-mode" required value={value.mode} onChange={event => {
            const nextMode = event.target.value;
            onChange({
              ...value,
              mode: nextMode,
              shape: nextMode === 'ADAPTIVE_LOAD' ? 'STEADY' : '',
            });
          }}>
            <option value="">Choose mode</option>
            <option value="SINGLE_RUN">Single-run profile</option>
            <option value="ADAPTIVE_LOAD">Adaptive steady-load trials</option>
          </select>
        </div>

        <div className={styles.selectField}>
          <label htmlFor="load-shape">Load shape</label>
          <select id="load-shape" required disabled={!value.mode} value={value.shape}
            onChange={event => onChange({ ...value, shape: event.target.value })}>
            <option value="">Choose shape</option>
            <option value="STEADY">Steady</option>
            {single && <><option value="RAMP">Ramp</option><option value="SPIKE">Spike</option></>}
          </select>
        </div>

        <TextField id="measurement-seconds" label="Measurement window length (seconds)" type="number" min={1} max={3600} step={1} required
          value={value.measurementSeconds}
          onChange={event => onChange({ ...value, measurementSeconds: event.target.value })}
          hint="Starts after warm-up. Ramp/spike tests measure a constant peak plateau." />

        {single && (
          <TextField id="profile-start-rate"
            label={value.shape === 'STEADY' ? 'Steady rate (iterations/s)' : 'Starting rate (iterations/s; 0 allowed)'}
            type="number" min={value.shape === 'STEADY' ? 1 : 0} max={10000} step={1} required value={value.startRate}
            onChange={event => onChange({ ...value, startRate: event.target.value })}
            hint={value.shape === 'STEADY' ? 'Held constant across the full run duration.' : 'Initial arrival rate before Stage 1 begins.'} />
        )}
      </div>

      {single && value.shape && value.shape !== 'STEADY' && (
        <div className={styles.stagesBlock}>
          <div className={styles.stagesHeader}>
            <div>
              <h3>Load stages</h3>
              <p>Stages include warm-up and recovery and must sum to the run duration. Equal consecutive targets hold a plateau.</p>
            </div>
            <div className={styles.stageSumMeta}>
              <span className={styles.mathPill} data-tone={stageMismatch ? 'warning' : stageSum > 0 && durationSeconds === stageSum ? 'success' : 'neutral'}>
                Stages total: {stageSum} s{durationSeconds !== undefined ? ` / ${durationSeconds} s` : ''}
              </span>
              {stageMismatch && onSyncDuration && (
                <Button variant="secondary" onClick={() => onSyncDuration(stageSum)}>
                  Set duration to {stageSum} s
                </Button>
              )}
            </div>
          </div>

          {value.stages.length > 0 && (
            <div className={styles.stageList}>
              {value.stages.map((stage, index) => (
                <div className={styles.stageRow} key={index}>
                  <span className={styles.stageBadge}>Stage {index + 1}</span>
                  <TextField id={`profile-stage-${index}-duration`} label={`Stage ${index + 1} duration (seconds)`}
                    type="number" min={1} max={3600} step={1} required value={stage.durationSeconds}
                    onChange={event => onChange({ ...value, stages: value.stages.map((item, at) => at === index ? { ...item, durationSeconds: event.target.value } : item) })} />
                  <TextField id={`profile-stage-${index}-rate`} label={`Stage ${index + 1} target (iterations/s)`}
                    type="number" min={0} max={10000} step={1} required value={stage.targetRate}
                    onChange={event => onChange({ ...value, stages: value.stages.map((item, at) => at === index ? { ...item, targetRate: event.target.value } : item) })} />
                  <Button variant="secondary" className={styles.removeStage}
                    onClick={() => onChange({ ...value, stages: value.stages.filter((_, at) => at !== index) })}>
                    Remove
                  </Button>
                </div>
              ))}
            </div>
          )}

          <div>
            <Button variant="secondary" disabled={value.stages.length >= 12}
              onClick={() => onChange({ ...value, stages: [...value.stages, { durationSeconds: '', targetRate: '' }] })}>
              <Icon name="plus" width={14} height={14} />Add stage
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
