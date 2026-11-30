'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button, Notice, TextField } from '../../components/form-controls';
import { PageHeading, RecordMetadata, StatusBadge } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import { ExperimentNavigation } from './experiment-navigation';
import { api, mutate } from '../../lib/api';
import type { Target, TargetPage } from '../targets/types';
import styles from './settings.module.css';
import { ExperimentReview, type Draft } from './experiment-review';
import { LoadProfileEditor, encodeProfile, profileValues, type LoadProfile, type ProfileValues } from './load-profile';
import { SloPolicyEditor, encodeSlo, sloValues, type SloValues } from './slo-policy';
import { ProfilePreview } from './profile-preview';
import { LoadSummary, SloSummary, SummaryRows } from './experiment-summary';
import summary from './experiment-summary.module.css';
import { SettingsAssistant, type EffectiveSettings, type SettingsChange, type SettingsSnapshot } from './settings-assistant';

const fields = [
  ['minimumRate', 'Minimum load (iterations/s)', 1, 10000, 1],
  ['maximumRate', 'Maximum load (iterations/s)', 1, 10000, 1],
  ['durationSeconds', 'Run duration including warm-up (seconds)', 1, 3600, 1],
  ['warmupSeconds', 'Warm-up excluded from measurement (seconds)', 0, 3599, 1],
  ['p95LatencyMs', 'Maximum latency (milliseconds)', 1, 600000, 1],
  ['maximumErrorRatio', 'Maximum error ratio (0–1)', 0, 1, 0.001],
  ['repetitions', 'Repetitions per tested load', 1, 20, 1],
  ['maximumRuns', 'Maximum total attempts (including retries)', 1, 100, 1],
  ['totalBudgetSeconds', 'Total time budget (seconds)', 1, 86400, 1],
] as const;

const executionFields = [
  ['precisionIterationsPerSecond', 'Search precision (iterations/s)', 1, 10000],
  ['preAllocatedVUs', 'Preallocated virtual users', 1, 1000],
  ['maximumVUs', 'Maximum virtual users', 1, 1000],
  ['workerCount', 'Worker count (single worker supported)', 1, 1],
  ['generatorCpuMillicores', 'Generator CPU limit (millicores)', 50, 4000],
  ['generatorMemoryMiB', 'Generator memory limit (MiB)', 64, 4096],
  ['requestTimeoutMs', 'Per-request timeout (milliseconds)', 1, 120000],
  ['startupTimeoutSeconds', 'Worker startup timeout (seconds)', 1, 300],
  ['gracefulStopSeconds', 'Graceful stop allowance (seconds)', 0, 60],
  ['maximumAttemptsPerRun', 'Maximum attempts per run (including first)', 1, 3],
] as const;

const generatorCapacityKeys = new Set([
  'precisionIterationsPerSecond',
  'preAllocatedVUs',
  'maximumVUs',
  'workerCount',
  'generatorCpuMillicores',
  'generatorMemoryMiB',
]);

const settingsLabels = {
  ...Object.fromEntries([...fields, ...executionFields].map(([key, label]) => [key, label])),
  minimumRate: 'Minimum load (iter/s)',
  maximumRate: 'Maximum load (iter/s)',
  durationSeconds: 'Run duration (s)',
  warmupSeconds: 'Warm-up (s)',
  latencyThresholdMs: 'Maximum latency (ms)',
  latencyPercentile: 'Latency percentile',
  measurementSeconds: 'Window (s)',
};

type Preset = {
  id: string;
  label: string;
  caption: string;
  values: Record<string, string>;
  executionValues: Record<string, string>;
  profile: ProfileValues;
  slo: SloValues;
};

const starterPresets: Preset[] = [
  {
    id: 'steady-smoke',
    label: 'Quick steady check',
    caption: '5 iter/s · 30 s · p95 ≤ 250 ms',
    values: {
      minimumRate: '1', maximumRate: '10', durationSeconds: '30', warmupSeconds: '5',
      p95LatencyMs: '250', maximumErrorRatio: '0.01', repetitions: '1', maximumRuns: '3', totalBudgetSeconds: '300',
    },
    executionValues: {
      precisionIterationsPerSecond: '', preAllocatedVUs: '20', maximumVUs: '50', workerCount: '1',
      generatorCpuMillicores: '250', generatorMemoryMiB: '256', requestTimeoutMs: '2000',
      startupTimeoutSeconds: '45', gracefulStopSeconds: '10', maximumAttemptsPerRun: '1',
    },
    profile: { mode: 'SINGLE_RUN', shape: 'STEADY', startRate: '5', measurementSeconds: '25', stages: [] },
    slo: { latencyPercentile: 'P95', throughputChoice: 'NONE', minimumThroughputRps: '', resourceChoice: 'NONE', cpu: '', memory: '' },
  },
  {
    id: 'ramp-profile',
    label: 'Ramp & hold',
    caption: '1 → 20 iter/s · 60 s · p95 ≤ 300 ms',
    values: {
      minimumRate: '1', maximumRate: '25', durationSeconds: '60', warmupSeconds: '15',
      p95LatencyMs: '300', maximumErrorRatio: '0.01', repetitions: '1', maximumRuns: '3', totalBudgetSeconds: '600',
    },
    executionValues: {
      precisionIterationsPerSecond: '', preAllocatedVUs: '30', maximumVUs: '100', workerCount: '1',
      generatorCpuMillicores: '500', generatorMemoryMiB: '512', requestTimeoutMs: '3000',
      startupTimeoutSeconds: '60', gracefulStopSeconds: '15', maximumAttemptsPerRun: '1',
    },
    profile: {
      mode: 'SINGLE_RUN', shape: 'RAMP', startRate: '1', measurementSeconds: '35',
      stages: [
        { durationSeconds: '15', targetRate: '20' },
        { durationSeconds: '35', targetRate: '20' },
        { durationSeconds: '10', targetRate: '0' },
      ],
    },
    slo: { latencyPercentile: 'P95', throughputChoice: 'NONE', minimumThroughputRps: '', resourceChoice: 'NONE', cpu: '', memory: '' },
  },
  {
    id: 'adaptive-search',
    label: 'Adaptive capacity',
    caption: '5–50 iter/s · step 5 · 45 s/trial',
    values: {
      minimumRate: '5', maximumRate: '50', durationSeconds: '45', warmupSeconds: '10',
      p95LatencyMs: '250', maximumErrorRatio: '0.01', repetitions: '1', maximumRuns: '8', totalBudgetSeconds: '900',
    },
    executionValues: {
      precisionIterationsPerSecond: '5', preAllocatedVUs: '30', maximumVUs: '120', workerCount: '1',
      generatorCpuMillicores: '500', generatorMemoryMiB: '512', requestTimeoutMs: '3000',
      startupTimeoutSeconds: '60', gracefulStopSeconds: '15', maximumAttemptsPerRun: '2',
    },
    profile: { mode: 'ADAPTIVE_LOAD', shape: 'STEADY', startRate: '', measurementSeconds: '35', stages: [] },
    slo: { latencyPercentile: 'P95', throughputChoice: 'NONE', minimumThroughputRps: '', resourceChoice: 'NONE', cpu: '', memory: '' },
  },
];

type Review = { valid: boolean; errors: string[]; maximumAttemptSeconds: number; reservedAttemptsPerLoad: number };
type ScenarioPage = { items: { id: string; name: string; latestVersion: number }[]; total: number };
type ScriptVersion = { scenarioId: string; name: string; version: number; sha256: string; approved: boolean };

export function ExperimentSettingsForm({ onFinalized }: { onFinalized: (id: string) => void }) {
  const [step, setStep] = useState(0);
  const stepHeading = useRef<HTMLHeadingElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const stepNames = ['Target & script', 'SLO policy', 'Load & budgets', 'Execution limits', 'Review & save'];
  function goToStep(next: number) {
    setStep(next);
    requestAnimationFrame(() => { stepHeading.current?.focus(); stepHeading.current?.scrollIntoView({ block: 'nearest' }); });
  }

  const [review, setReview] = useState<Review>();
  const [error, setError] = useState('');
  const [presetNotice, setPresetNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Draft>();
  const [values, setValues] = useState<Record<string, string>>({});
  const [executionValues, setExecutionValues] = useState<Record<string, string>>({});
  const [profile, setProfile] = useState(profileValues());
  const [slo, setSlo] = useState(sloValues());
  const [targetId, setTargetId] = useState('');
  const [targets, setTargets] = useState<TargetPage>();
  const [offset, setOffset] = useState(0);
  const [targetRetry, setTargetRetry] = useState(0);
  const [targetError, setTargetError] = useState('');
  const [saved, setSaved] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [scenarioId, setScenarioId] = useState('');
  const [scenarioVersion, setScenarioVersion] = useState('');
  const [scenarios, setScenarios] = useState<ScenarioPage>();
  const [scenarioOffset, setScenarioOffset] = useState(0);
  const [scenarioRetry, setScenarioRetry] = useState(0);
  const [scenarioError, setScenarioError] = useState('');
  const [script, setScript] = useState<ScriptVersion>();
  const [scriptError, setScriptError] = useState('');
  const [selectedTarget, setSelectedTarget] = useState<Target>();
  const [latestScript, setLatestScript] = useState<ScriptVersion>();
  const [versionLimit, setVersionLimit] = useState(25);

  const listedTarget = targets?.items.find(item => item.id === targetId);
  const resolvedTarget = listedTarget ?? (selectedTarget?.id === targetId ? selectedTarget : undefined);
  const listedScript = scenarios?.items.find(item => item.id === scenarioId);
  const targetName = resolvedTarget?.name;
  const latest = latestScript?.scenarioId === scenarioId ? latestScript : undefined;
  const scriptName = listedScript?.name ?? latest?.name ?? (script?.scenarioId === scenarioId ? script.name : undefined);
  const newestVersion = Math.max(listedScript?.latestVersion ?? latest?.version ?? 0, Number(scenarioVersion));

  const duration = values.durationSeconds ? Number(values.durationSeconds) : undefined;
  const warmup = values.warmupSeconds !== undefined && values.warmupSeconds !== '' ? Number(values.warmupSeconds) : undefined;
  const measurement = profile.measurementSeconds ? Number(profile.measurementSeconds) : undefined;
  const windowOverflow = duration !== undefined && warmup !== undefined && measurement !== undefined && warmup + measurement > duration;

  const canPlot = profile.mode === 'SINGLE_RUN' && !!profile.shape && profile.startRate !== ''
    && duration !== undefined && warmup !== undefined && measurement !== undefined
    && duration > 0 && warmup >= 0 && measurement > 0 && warmup + measurement <= duration
    && (profile.shape === 'STEADY' || (profile.stages.length > 0 && profile.stages.every(stage => Number(stage.durationSeconds) > 0 && stage.targetRate !== '')
      && profile.stages.reduce((total, stage) => total + Number(stage.durationSeconds), 0) === duration));

  const reviewedPolicy = step === 4 ? encodeSlo(slo, { p95LatencyMs: Number(values.p95LatencyMs), maximumErrorRatio: Number(values.maximumErrorRatio) }) : null;
  const versions = Array.from({ length: Math.min(versionLimit, newestVersion) }, (_, index) => newestVersion - index);

  // Per-step completion indicators for the progress stepper.
  const stepDone = [
    Boolean(targetId && scenarioId && scenarioVersion),
    Boolean(slo.latencyPercentile && values.p95LatencyMs && values.maximumErrorRatio !== undefined && values.maximumErrorRatio !== '' && slo.throughputChoice && slo.resourceChoice),
    Boolean(profile.mode && profile.shape && profile.measurementSeconds && values.minimumRate && values.maximumRate && values.durationSeconds && values.warmupSeconds !== undefined && values.warmupSeconds !== '' && values.repetitions && values.maximumRuns && values.totalBudgetSeconds && !windowOverflow),
    executionFields
      .filter(([key]) => key !== 'precisionIterationsPerSecond' || profile.mode !== 'SINGLE_RUN')
      .every(([key]) => executionValues[key] !== undefined && executionValues[key] !== ''),
    Boolean(draft && !dirty),
  ];

  const attemptCeiling = duration !== undefined && executionValues.startupTimeoutSeconds && executionValues.gracefulStopSeconds
    ? duration + Number(executionValues.startupTimeoutSeconds) + Number(executionValues.gracefulStopSeconds)
    : undefined;

  useEffect(() => {
    let active = true; setScenarios(undefined); setScenarioError('');
    void api<ScenarioPage>(`/api/scenarios?offset=${scenarioOffset}&limit=12`).then(value => { if (active) setScenarios(value); })
      .catch(reason => { if (active) setScenarioError(reason.message); });
    return () => { active = false; };
  }, [scenarioOffset, scenarioRetry]);

  useEffect(() => {
    let active = true; setScript(undefined); setScriptError('');
    if (scenarioId && Number.isInteger(Number(scenarioVersion)) && Number(scenarioVersion) > 0) {
      void api<ScriptVersion>(`/api/scenarios/${encodeURIComponent(scenarioId)}/versions/${encodeURIComponent(scenarioVersion)}`)
        .then(value => { if (active) setScript(value); }).catch(reason => { if (active) setScriptError(reason.message); });
    }
    return () => { active = false; };
  }, [scenarioId, scenarioVersion]);

  useEffect(() => {
    let active = true;
    setTargets(undefined); setTargetError('');
    void api<TargetPage>(`/api/targets?offset=${offset}&limit=12`)
      .then(value => { if (active) setTargets(value); })
      .catch(reason => { if (active) setTargetError(reason.message); });
    return () => { active = false; };
  }, [offset, targetRetry]);

  useEffect(() => {
    if (!targetId || !targets || listedTarget) return;
    let active = true;
    void api<Target>(`/api/targets/${encodeURIComponent(targetId)}`).then(value => { if (active && value.id === targetId) setSelectedTarget(value); }).catch(() => {});
    return () => { active = false; };
  }, [targetId, targets, listedTarget]);

  useEffect(() => {
    if (!scenarioId || !scenarios || listedScript) return;
    let active = true;
    void api<ScriptVersion>(`/api/scenarios/${encodeURIComponent(scenarioId)}`).then(value => { if (active && value.scenarioId === scenarioId) setLatestScript(value); }).catch(() => {});
    return () => { active = false; };
  }, [scenarioId, scenarios, listedScript]);

  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('draft');
    if (!id) return;
    let active = true;
    setBusy(true);
    void api<Draft>(`/api/experiments/drafts/${encodeURIComponent(id)}`)
      .then(value => {
        if (!active) return;
        setDraft(value); setTargetId(value.targetId);
        setScenarioId(value.scenarioId ?? ''); setScenarioVersion(value.scenarioVersion ? String(value.scenarioVersion) : ''); setDirty(false);
        setValues(Object.fromEntries(Object.entries(value.settings).map(([key, number]) => [key, String(number)])));
        setExecutionValues(Object.fromEntries(Object.entries(value.executionBounds ?? {}).map(([key, number]) => [key, number == null ? '' : String(number)])));
        setProfile(profileValues(value.loadProfile));
        setSlo(sloValues(value.sloPolicy));
      }).catch(reason => { if (active) setError(reason.message); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, []);

  function applyPreset(preset: Preset) {
    setValues(preset.values);
    setExecutionValues(preset.executionValues);
    setProfile(preset.profile);
    setSlo(preset.slo);
    setDirty(true); setSaved(false); setReview(undefined); setError('');
    setPresetNotice(`Applied "${preset.label}" starter values. Review and adjust any field before validating or saving.`);
  }

  function effectiveSettings(element: HTMLFormElement): EffectiveSettings {
    const data = new FormData(element);
    const settings = Object.fromEntries(fields.map(([key]) => [key, Number(data.get(key))]));
    const executionBounds = Object.fromEntries(executionFields.map(([key]) => [key,
      key === 'precisionIterationsPerSecond' && profile.mode === 'SINGLE_RUN' ? null : Number(data.get(key))]));
    return { settings, executionBounds, loadProfile: encodeProfile(profile, settings.durationSeconds), sloPolicy: encodeSlo(slo, settings) };
  }

  function readCurrentSettings() {
    if (!form.current) return null;
    const controls = form.current.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-setup-step]:not([data-setup-step="0"]) :is(input, select)');
    return Array.from(controls).every(control => control.validity.valid) ? effectiveSettings(form.current) : null;
  }

  function settingsSnapshot(): SettingsSnapshot {
    return {
      current: readCurrentSettings(),
      fields: {
        ...values, ...executionValues,
        latencyThresholdMs: values.p95LatencyMs,
        latencyPercentile: slo.latencyPercentile,
        measurementSeconds: profile.measurementSeconds,
      },
      profile,
      revision: JSON.stringify([values, executionValues, profile, slo, targetId, scenarioId, scenarioVersion, draft?.revision]),
    };
  }

  function applySettings(changes: SettingsChange[], loadProfile?: LoadProfile) {
    const proposed = Object.fromEntries(changes.map(({ field, value }) => [field, String(value)]));
    const selected = (controls: ReadonlyArray<readonly [string, ...unknown[]]>) => Object.fromEntries(controls.flatMap(([key]) => {
      const field = key === 'p95LatencyMs' ? 'latencyThresholdMs' : key;
      return Object.hasOwn(proposed, field) ? [[key, proposed[field]]] : [];
    }));
    setValues(previous => ({ ...previous, ...selected(fields) }));
    setExecutionValues(previous => ({ ...previous, ...selected(executionFields) }));
    if (loadProfile) setProfile(profileValues(loadProfile));
    else if (proposed.measurementSeconds) setProfile(previous => ({ ...previous, measurementSeconds: proposed.measurementSeconds }));
    if (proposed.latencyPercentile) setSlo(previous => ({ ...previous, latencyPercentile: `P${proposed.latencyPercentile}` }));
    setDirty(true); setSaved(false); setReview(undefined); setError(''); setPresetNotice('');
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (reviewBusy) return;
    const invalid = Array.from(event.currentTarget.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, select, textarea')).find(control => !control.checkValidity());
    if (invalid) {
      const section = invalid.closest<HTMLElement>('[data-setup-step]');
      setError('Complete the highlighted field before validating or saving.');
      if (section) goToStep(Number(section.dataset.setupStep));
      requestAnimationFrame(() => invalid.reportValidity());
      return;
    }
    const effective = effectiveSettings(event.currentTarget);
    const save = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'save';
    setBusy(true); setError(''); setReview(undefined); setSaved(false);
    try {
      if (save) {
        const value = await mutate<Draft>(draft ? `/api/experiments/drafts/${draft.id}` : '/api/experiments/drafts', draft ? 'PUT' : 'POST',
          { targetId, ...effective, revision: draft?.revision, scenarioId: scenarioId || null, scenarioVersion: scenarioVersion ? Number(scenarioVersion) : null });
        setDraft(value); setSaved(true); setDirty(false);
        window.history.replaceState(null, '', `/experiments/new/?draft=${encodeURIComponent(value.id)}`);
      } else {
        setReview(await mutate<Review>('/api/experiments/settings/validate-effective', 'POST', effective));
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Cannot validate settings.');
    } finally {
      setBusy(false);
    }
  }

  const errorPercentText = values.maximumErrorRatio && Number.isFinite(Number(values.maximumErrorRatio))
    ? `${Number((Number(values.maximumErrorRatio) * 100).toPrecision(12))}%`
    : undefined;

  return <>
    <PageHeading
      title={draft ? 'Edit experiment draft' : 'Configure experiment'}
      description="Define the target system, SLO thresholds, load profile and generator limits, then review and finalize an immutable input snapshot."
      back={{ href: '/experiments/', label: 'Back to experiments' }}
      breadcrumbs={[
        { label: 'Experiments', href: '/experiments/' },
        { label: draft ? `Draft rev ${draft.revision}` : 'Configure test' },
      ]}
      actions={draft && <>
        <RecordMetadata name={targetName}>
          Revision {draft.revision}{draft.updatedAt && <> · Updated <time dateTime={draft.updatedAt}>{new Date(draft.updatedAt).toLocaleString('en-GB', { timeZone: 'UTC' })} UTC</time></>}
        </RecordMetadata>
        <StatusBadge tone="warning">{dirty ? 'Unsaved edits' : 'Draft saved'}</StatusBadge>
      </>}
    />
    <ExperimentNavigation screen="setup" />

    <nav className={styles.stepperBar} aria-label="Setup steps">
      {stepNames.map((name, index) => (
        <button key={name} type="button" className={styles.stepPill}
          aria-current={step === index ? 'step' : undefined}
          data-complete={stepDone[index]}
          onClick={() => goToStep(index)}>
          <span className={styles.stepIndex}>
            {stepDone[index] && step !== index ? <Icon name="check" width={13} height={13} /> : index + 1}
          </span>
          <span className={styles.stepLabel}>{name}</span>
        </button>
      ))}
    </nav>

    <div className={step === 4 ? styles.builderSingle : styles.builderGrid}>
      <div className={styles.builderMain}>
        {step < 4 && (
          <section className={styles.presetBar} aria-label="Editable starter presets">
            <div className={styles.presetHeader}>
              <strong>Starter presets</strong>
              <span>Populate editable defaults for SLOs, load profile and generator limits without overwriting target or script.</span>
            </div>
            <div className={styles.presetButtons}>
              {starterPresets.map(preset => (
                <button key={preset.id} type="button" className={styles.presetBtn} disabled={busy || reviewBusy}
                  onClick={() => applyPreset(preset)}>
                  <strong>{preset.label}</strong>
                  <span>{preset.caption}</span>
                </button>
              ))}
            </div>
            {presetNotice && <p className={styles.presetNotice} role="status">{presetNotice}</p>}
          </section>
        )}

        <form ref={form} noValidate className={step === 4 ? `${styles.form} ${styles.reviewForm}` : styles.form}
          onSubmit={event => { if (step !== 4) { event.preventDefault(); goToStep(step + 1); } else void submit(event); }}
          onChange={() => { setReview(undefined); setError(''); setSaved(false); setDirty(true); setPresetNotice(''); }}>
          <div className={styles.stepTitleRow}>
            <h2 ref={stepHeading} tabIndex={-1} className={styles.stepHeading}>{stepNames[step]}</h2>
            <span className={styles.stepCounter}>Step {step + 1} of {stepNames.length}</span>
          </div>

          <div data-setup-step={0} hidden={step !== 0}>
            <fieldset disabled={busy || reviewBusy} className={styles.fields}>
              <legend>Choose a target system and approved script</legend>

              <div className={styles.subGroup}>
                <h3>Target system</h3>
                <div className={styles.selectField}>
                  <label htmlFor="experiment-system">Registered system</label>
                  <select id="experiment-system" value={targetId} onChange={event => setTargetId(event.target.value)}>
                    <option value="">Choose a registered system</option>
                    {targetId && !listedTarget && <option value={targetId}>{targetName ?? 'Selected system'}</option>}
                    {targets?.items.map(target => <option key={target.id} value={target.id}>{target.name} ({target.environment.toLowerCase()})</option>)}
                  </select>
                </div>
                {!targets && !targetError && <p role="status">Loading systems…</p>}
                {targetError && <>
                  <Notice title="Cannot load systems" tone="error">{targetError}</Notice>
                  <div><Button onClick={() => setTargetRetry(value => value + 1)}>Retry systems</Button></div>
                </>}
                {targets && targets.total > 12 && (
                  <div className={styles.pagerRow}>
                    <Button variant="secondary" disabled={!offset} onClick={() => setOffset(value => Math.max(0, value - 12))}>Previous systems</Button>
                    <Button variant="secondary" disabled={offset + 12 >= targets.total} onClick={() => setOffset(value => value + 12)}>Next systems</Button>
                    <span>{targets.total ? `Systems ${offset + 1}–${Math.min(offset + 12, targets.total)} of ${targets.total}` : 'Register a system before saving a draft.'}</span>
                  </div>
                )}
                {resolvedTarget && (
                  <div className={styles.selectionPreview}>
                    <div>
                      <strong>{resolvedTarget.name}</strong>
                      <span className={styles.previewMeta}>{resolvedTarget.baseUrl}</span>
                    </div>
                    <div className={styles.previewBadges}>
                      <StatusBadge tone="info">{resolvedTarget.environment.toLowerCase()}</StatusBadge>
                      <span className={styles.monoChip}>{resolvedTarget.namespace} / {resolvedTarget.deployment} / {resolvedTarget.container}</span>
                    </div>
                  </div>
                )}
              </div>

              <div className={styles.subGroup}>
                <h3>Approved k6 script</h3>
                <div className={styles.boundFields}>
                  <div className={styles.selectField}>
                    <label htmlFor="experiment-scenario">Scenario</label>
                    <select id="experiment-scenario" value={scenarioId} onChange={event => {
                      setScenarioId(event.target.value);
                      setScenarioVersion(String(scenarios?.items.find(item => item.id === event.target.value)?.latestVersion ?? ''));
                      setVersionLimit(25);
                    }}>
                      <option value="">Choose a scenario (required to finalize)</option>
                      {scenarioId && !listedScript && <option value={scenarioId}>{scriptName ?? 'Selected script'}</option>}
                      {scenarios?.items.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                    </select>
                  </div>
                  <div className={styles.selectField}>
                    <label htmlFor="experiment-scenario-version">Exact script version</label>
                    <select id="experiment-scenario-version" required={!!scenarioId} disabled={!scenarioId} value={scenarioVersion}
                      onChange={event => setScenarioVersion(event.target.value)}>
                      <option value="">Choose a version</option>
                      {scenarioVersion && !versions.includes(Number(scenarioVersion)) && <option value={scenarioVersion}>Version {scenarioVersion}</option>}
                      {versions.map(version => <option key={version} value={version}>Version {version}</option>)}
                    </select>
                  </div>
                </div>
                {!scenarios && !scenarioError && <p role="status">Loading scenarios…</p>}
                {scenarioError && <>
                  <Notice title="Cannot load scenarios" tone="error">{scenarioError}</Notice>
                  <div><Button onClick={() => setScenarioRetry(value => value + 1)}>Retry scenarios</Button></div>
                </>}
                {scenarios && scenarios.total > 12 && (
                  <div className={styles.pagerRow}>
                    <Button variant="secondary" disabled={!scenarioOffset} onClick={() => setScenarioOffset(value => Math.max(0, value - 12))}>Previous scenarios</Button>
                    <Button variant="secondary" disabled={scenarioOffset + 12 >= scenarios.total} onClick={() => setScenarioOffset(value => value + 12)}>Next scenarios</Button>
                  </div>
                )}
                {newestVersion > versionLimit && (
                  <div><Button variant="secondary" onClick={() => setVersionLimit(value => value + 25)}>Show earlier versions</Button></div>
                )}
                {scriptError && <Notice title="Cannot load script version" tone="error">{scriptError}</Notice>}
                {script && (
                  <div className={styles.selectionPreview}>
                    <div>
                      <strong>{script.name} · v{script.version}</strong>
                      <span className={styles.previewMeta}>SHA-256: <code>{script.sha256.slice(0, 24)}…</code></span>
                    </div>
                    <div className={styles.previewBadges}>
                      <StatusBadge tone={script.approved ? 'success' : 'warning'}>
                        {script.approved ? 'Approved saved version' : 'Unapproved saved version'}
                      </StatusBadge>
                      <Link className={styles.inlineLink} href={`/scenarios/editor/?id=${encodeURIComponent(script.scenarioId)}&version=${script.version}`}>
                        Open in editor <Icon name="arrow" width={13} height={13} />
                      </Link>
                    </div>
                  </div>
                )}
                {!script && (
                  <div>
                    <Link className={styles.inlineLink} href={scenarioId ? `/scenarios/?id=${encodeURIComponent(scenarioId)}&version=${encodeURIComponent(scenarioVersion)}` : '/scenarios/'}>
                      Edit or approve a script in Scripts <Icon name="arrow" width={13} height={13} />
                    </Link>
                  </div>
                )}
              </div>
            </fieldset>
          </div>

          <div data-setup-step={1} hidden={step !== 1}>
            <fieldset disabled={busy || reviewBusy} className={styles.fields}>
              <legend>SLO policy</legend>
              <SloPolicyEditor value={slo} onChange={value => { setSlo(value); setDirty(true); setSaved(false); setReview(undefined); }}
                latencyThreshold={values.p95LatencyMs ?? ''} errorRatio={values.maximumErrorRatio ?? ''}
                onLatency={value => setValues(previous => ({ ...previous, p95LatencyMs: value }))}
                onError={value => setValues(previous => ({ ...previous, maximumErrorRatio: value }))} />
              {draft && !draft.sloPolicy && (
                <Notice title="SLO review needed">Choose an explicit percentile and throughput condition before creating a new review of this older draft.</Notice>
              )}
              {draft?.sloPolicy && draft.sloPolicy.resourceConditions == null && (
                <Notice title="Resource SLO review needed">Choose target resource conditions or explicitly leave them unconfigured before creating a new review.</Notice>
              )}
            </fieldset>
          </div>

          <div data-setup-step={2} hidden={step !== 2}>
            <fieldset disabled={busy || reviewBusy} className={styles.fields}>
              <legend>Load profile and measurement</legend>
              <p className={styles.leadHint}>Iterations/s equals HTTP requests/s only when each iteration sends exactly one request.</p>

              {step === 2 && canPlot && duration !== undefined && warmup !== undefined && (
                <div className={styles.livePreviewBox}>
                  <ProfilePreview profile={encodeProfile(profile, duration)} durationSeconds={duration} warmupSeconds={warmup} />
                </div>
              )}

              <LoadProfileEditor value={profile}
                durationSeconds={duration}
                onSyncDuration={seconds => { setValues(previous => ({ ...previous, durationSeconds: String(seconds) })); setDirty(true); setSaved(false); setReview(undefined); }}
                onChange={value => { setProfile(value); setDirty(true); setSaved(false); setReview(undefined); }} />
              {draft && !draft.loadProfile && (
                <Notice title="Load profile needed">This older draft has no explicit load profile. Choose and save one before creating a new review.</Notice>
              )}

              <div className={styles.subGroup}>
                <div className={styles.subGroupHead}>
                  <h3>Rate bounds, timing &amp; trial budgets</h3>
                  {duration !== undefined && warmup !== undefined && measurement !== undefined && (
                    <span className={styles.mathPill} data-tone={windowOverflow ? 'danger' : 'success'}>
                      {windowOverflow
                        ? `Warm-up (${warmup} s) + window (${measurement} s) exceeds duration (${duration} s)`
                        : `Measurement window: ${warmup}–${warmup + measurement} s of ${duration} s`}
                    </span>
                  )}
                </div>
                <div className={styles.boundFields}>
                  {fields.filter(([key]) => key !== 'p95LatencyMs' && key !== 'maximumErrorRatio').map(([key, label, min, max, fieldStep]) => (
                    <TextField key={key} id={key} name={key} label={label} type="number" required min={min} max={max} step={fieldStep}
                      value={values[key] ?? ''} onChange={event => setValues(previous => ({ ...previous, [key]: event.target.value }))} />
                  ))}
                </div>
              </div>
            </fieldset>
          </div>

          <div data-setup-step={3} hidden={step !== 3}>
            <fieldset disabled={busy || reviewBusy} className={styles.fields}>
              <legend>Generator and execution limits</legend>
              <p className={styles.leadHint}>Resources apply to the load generator. Startup, shutdown and retries consume the attempt and time budgets.</p>

              <div className={styles.subGroup}>
                <h3>Load generator capacity</h3>
                <div className={styles.boundFields}>
                  {executionFields
                    .filter(([key]) => generatorCapacityKeys.has(key) && (key !== 'precisionIterationsPerSecond' || profile.mode !== 'SINGLE_RUN'))
                    .map(([key, label, min, max]) => (
                      <TextField key={key} id={key} name={key} label={label} type="number" required min={min} max={max} step={1}
                        value={executionValues[key] ?? ''} onChange={event => setExecutionValues(previous => ({ ...previous, [key]: event.target.value }))} />
                    ))}
                </div>
              </div>

              <div className={styles.subGroup}>
                <div className={styles.subGroupHead}>
                  <h3>Timeouts &amp; retry ceilings</h3>
                  {attemptCeiling !== undefined && (
                    <span className={styles.mathPill} data-tone="neutral">
                      Estimated attempt ceiling: {attemptCeiling} s
                    </span>
                  )}
                </div>
                <div className={styles.boundFields}>
                  {executionFields
                    .filter(([key]) => !generatorCapacityKeys.has(key))
                    .map(([key, label, min, max]) => (
                      <TextField key={key} id={key} name={key} label={label} type="number" required min={min} max={max} step={1}
                        value={executionValues[key] ?? ''} onChange={event => setExecutionValues(previous => ({ ...previous, [key]: event.target.value }))} />
                    ))}
                </div>
              </div>

              {draft && !draft.executionBounds && (
                <Notice title="Execution limits needed">This older draft has no recorded execution limits. Complete these fields and save a new revision before reviewing it.</Notice>
              )}
            </fieldset>
          </div>

          {reviewedPolicy && (
            <div className={summary.stack}>
              <div className={styles.reviewActionBar}>
                <div>
                  <strong>Save &amp; validate draft</strong>
                  <p>Save your configuration to unlock exact input review and snapshot finalization.</p>
                </div>
                <div className={summary.actions}>
                  <Button type="submit" variant="secondary" disabled={busy || reviewBusy}>Validate settings</Button>
                  <Button type="submit" name="action" value="save" busy={busy} disabled={reviewBusy || !targetId}>Save draft</Button>
                </div>
              </div>

              <SloSummary percentile={slo.latencyPercentile} latency={values.p95LatencyMs} errorRatio={values.maximumErrorRatio}
                throughputKind={reviewedPolicy.throughputKind} throughput={slo.minimumThroughputRps}
                throughputEmpty={slo.throughputChoice === 'NONE' ? 'Not configured' : slo.throughputChoice ? 'Not entered' : 'Not selected'}
                resources={reviewedPolicy.resourceConditions} resourceEmpty={slo.resourceChoice === 'NONE' ? 'Not configured' : slo.resourceChoice ? 'Not entered' : 'Not selected'}
                httpDefinition edit={<Button variant="secondary" disabled={busy || reviewBusy} onClick={() => goToStep(1)}>Edit SLO policy</Button>} />

              <LoadSummary profile={canPlot ? encodeProfile(profile, duration!) : null} duration={duration} warmup={warmup}
                edit={<Button variant="secondary" disabled={busy || reviewBusy} onClick={() => goToStep(2)}>Edit load &amp; budgets</Button>} rows={[
                  ['Test mode', profile.mode === 'SINGLE_RUN' ? 'Single-run profile' : profile.mode === 'ADAPTIVE_LOAD' ? 'Adaptive steady-load trials' : 'Not selected'],
                  ['Load shape', profile.shape ? profile.shape.toLowerCase() : 'Not selected'],
                  ['Starting rate', profile.mode === 'ADAPTIVE_LOAD' ? 'Selected per trial' : profile.startRate ? `${profile.startRate} iterations/s` : 'Not entered'],
                  ['Load bounds', values.minimumRate && values.maximumRate ? `${values.minimumRate}–${values.maximumRate} iterations/s` : 'Not entered'],
                  ['Duration / warm-up', duration !== undefined && warmup !== undefined ? `${duration} s total / ${warmup} s excluded` : 'Not entered'],
                  ['Measurement window', measurement !== undefined && warmup !== undefined ? `${warmup}–${warmup + measurement} s (${measurement} s)` : 'Not entered'],
                ]} />

              <section className={summary.section} aria-label="System and script">
                <div className={summary.sectionHead}>
                  <h3>System and script</h3>
                  <Button variant="secondary" disabled={busy || reviewBusy} onClick={() => goToStep(0)}>Edit target &amp; script</Button>
                </div>
                <SummaryRows rows={[
                  ['System', targetName ?? (targetId ? 'Selected system' : 'Not selected')],
                  ['Script', scriptName && scenarioVersion ? `${scriptName} · version ${scenarioVersion}` : 'Not selected'],
                  ['Script approval', script ? script.approved ? 'Approved' : 'Unapproved' : 'Unavailable'],
                ]} />
              </section>

              <details className={summary.more}>
                <summary>Execution limits and budgets</summary>
                <SummaryRows rows={[
                  ...fields.filter(([key]) => ['repetitions', 'maximumRuns', 'totalBudgetSeconds'].includes(key)).map(([key, label]): [string, string | undefined] => [label, values[key] || undefined]),
                  ...executionFields.filter(([key]) => key !== 'precisionIterationsPerSecond' || profile.mode !== 'SINGLE_RUN').map(([key, label]): [string, string | undefined] => [label, executionValues[key] || undefined]),
                ]} />
                <div className={styles.actions}>
                  <Button variant="secondary" disabled={busy || reviewBusy} onClick={() => goToStep(3)}>Edit execution limits</Button>
                </div>
              </details>
            </div>
          )}

          {error && <Notice title="Validation unavailable" tone="error">{error}</Notice>}
          {saved && <Notice title="Draft saved">Bookmark this page to reopen the saved settings. Saving does not approve or start a load test.</Notice>}
          {review && (review.valid
            ? <Notice title="Settings validated">Each attempt has a {review.maximumAttemptSeconds} s ceiling. The budget reserves {review.reservedAttemptsPerLoad} attempts per tested load. Validation does not save or approve inputs.</Notice>
            : <Notice title="Review settings" tone="error">{review.errors.join(' ')}</Notice>)}

          <div className={styles.stepActions}>
            <Button variant="secondary" disabled={step === 0 || busy || reviewBusy} onClick={() => goToStep(step - 1)}>
              <Icon name="arrowLeft" width={14} height={14} />Back
            </Button>
            <div className={styles.stepActionRight}>
              {draft && <a className={styles.inlineLink} href={`/experiments/new/?draft=${encodeURIComponent(draft.id)}`}>Reload saved draft</a>}
              {step < 4 && (
                <Button disabled={busy || reviewBusy} onClick={() => goToStep(step + 1)}>
                  Next: {stepNames[step + 1]} <Icon name="arrow" width={14} height={14} />
                </Button>
              )}
            </div>
          </div>
        </form>

        <div hidden={step !== 4}>
          {draft && <ExperimentReview draft={draft} dirty={dirty || busy} onFinalized={onFinalized} onBusyChange={setReviewBusy} />}
        </div>
      </div>

      {step < 4 && (
        <aside className={styles.builderAside} aria-label="Configuration blueprint and AI assistant">
          <section className={styles.blueprintCard}>
            <div className={styles.blueprintHead}>
              <h3>Configuration blueprint</h3>
              <span className={styles.blueprintCount}>{stepDone.slice(0, 4).filter(Boolean).length}/4 ready</span>
            </div>
            <div className={styles.blueprintList}>
              <button type="button" className={styles.blueprintItem} onClick={() => goToStep(0)}>
                <span className={styles.blueprintKey}>System</span>
                <span className={styles.blueprintVal}>{targetName ?? <span className={styles.unsetText}>Not selected</span>}</span>
              </button>
              <button type="button" className={styles.blueprintItem} onClick={() => goToStep(0)}>
                <span className={styles.blueprintKey}>Script</span>
                <span className={styles.blueprintVal}>
                  {scriptName && scenarioVersion ? `${scriptName} · v${scenarioVersion}` : <span className={styles.unsetText}>Not selected</span>}
                  {script && <span className={styles.blueprintTag} data-approved={script.approved}>{script.approved ? 'Approved' : 'Unapproved'}</span>}
                </span>
              </button>
              <button type="button" className={styles.blueprintItem} onClick={() => goToStep(1)}>
                <span className={styles.blueprintKey}>SLO target</span>
                <span className={styles.blueprintVal}>
                  {slo.latencyPercentile && values.p95LatencyMs
                    ? `${slo.latencyPercentile.toLowerCase()} ≤ ${values.p95LatencyMs} ms${errorPercentText ? ` · err ≤ ${errorPercentText}` : ''}`
                    : <span className={styles.unsetText}>Not configured</span>}
                </span>
              </button>
              <button type="button" className={styles.blueprintItem} onClick={() => goToStep(2)}>
                <span className={styles.blueprintKey}>Load profile</span>
                <span className={styles.blueprintVal}>
                  {profile.mode && profile.shape
                    ? `${profile.mode === 'ADAPTIVE_LOAD' ? 'Adaptive' : profile.shape.toLowerCase()}${duration ? ` · ${duration} s` : ''}${values.minimumRate && values.maximumRate ? ` · ${values.minimumRate}–${values.maximumRate} iter/s` : ''}`
                    : <span className={styles.unsetText}>Not configured</span>}
                </span>
              </button>
              <button type="button" className={styles.blueprintItem} onClick={() => goToStep(3)}>
                <span className={styles.blueprintKey}>Generator</span>
                <span className={styles.blueprintVal}>
                  {executionValues.maximumVUs && executionValues.generatorCpuMillicores
                    ? `${executionValues.preAllocatedVUs || '?'}–${executionValues.maximumVUs} VUs · ${executionValues.generatorCpuMillicores} mCPU`
                    : <span className={styles.unsetText}>Not configured</span>}
                </span>
              </button>
            </div>
            <div className={styles.blueprintActions}>
              <Button variant="secondary" disabled={busy || reviewBusy} onClick={() => goToStep(4)}>
                Review &amp; save
              </Button>
            </div>
          </section>

          <SettingsAssistant labels={settingsLabels} read={settingsSnapshot} apply={applySettings} disabled={busy || reviewBusy} />

          <div className={styles.asideLinks}>
            <Link href="/assistant/?task=EDIT">Open full Assistant chat</Link>
            <Link href="/experiments/planning/">Optimization planning tools</Link>
          </div>
        </aside>
      )}
    </div>
  </>;
}
