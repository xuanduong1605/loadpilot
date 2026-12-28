'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useAssistantDock, useAssistantPageBridge } from '../../components/assistant-dock';
import { Button, Notice, TextField } from '../../components/form-controls';
import { PageHeading, StatusBadge } from '../../components/console-ui';
import { HelpTip } from '../../components/help-tip';
import { Icon } from '../../components/icon';
import { useSystemScope } from '../../components/system-scope';
import { changedScriptLines } from './snapshot-comparison';
import { api, mutate } from '../../lib/api';
import { humanize } from '../../lib/format';
import type { Target } from '../targets/types';
import styles from './settings.module.css';
import { ExperimentReview, type Draft } from './experiment-review';
import { LoadProfileEditor, encodeProfile, profileValues, type LoadProfile, type ProfileValues } from './load-profile';
import { SloPolicyEditor, encodeSlo, sloValues, type SloValues } from './slo-policy';
import { ProfilePreview } from './profile-preview';
import { LoadSummary, SloSummary, SummaryRows } from './experiment-summary';
import summary from './experiment-summary.module.css';
import { type EffectiveSettings, type SettingsChange, type SettingsSnapshot } from './settings-assistant';
import { setCustomRecordName, useExperimentNames } from './experiment-names';

const fields = [
  ['minimumRate', 'Min load (iter/s)', 1, 10000, 1],
  ['maximumRate', 'Max load (iter/s)', 1, 10000, 1],
  ['durationSeconds', 'Total duration (s)', 1, 3600, 1],
  ['warmupSeconds', 'Warm-up (s)', 0, 3599, 1],
  ['p95LatencyMs', 'Max latency (ms)', 1, 600000, 1],
  ['maximumErrorRatio', 'Max error rate (%)', 0, 1, 0.001],
  ['repetitions', 'Repetitions per load', 1, 20, 1],
  ['maximumRuns', 'Max runs', 1, 100, 1],
  ['totalBudgetSeconds', 'Total time budget (s)', 1, 86400, 1],
] as const;

const executionFields = [
  ['precisionIterationsPerSecond', 'Search precision (iter/s)', 1, 10000],
  ['preAllocatedVUs', 'Starting virtual users', 1, 1000],
  ['maximumVUs', 'Max virtual users', 1, 1000],
  ['workerCount', 'Workers', 1, 1],
  ['generatorCpuMillicores', 'Worker CPU limit (mCPU)', 50, 4000],
  ['generatorMemoryMiB', 'Worker memory limit (MiB)', 64, 4096],
  ['requestTimeoutMs', 'Request timeout (ms)', 1, 120000],
  ['startupTimeoutSeconds', 'Worker start timeout (s)', 1, 300],
  ['gracefulStopSeconds', 'Stop timeout (s)', 0, 60],
  ['maximumAttemptsPerRun', 'Max attempts per run', 1, 3],
] as const;

const settingsLabels = {
  ...Object.fromEntries([...fields, ...executionFields].map(([key, label]) => [key, label])),
  latencyThresholdMs: 'Max latency (ms)',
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
    label: 'Steady load',
    caption: '5 iter/s for 30 s',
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
    label: 'Ramp up',
    caption: '1 to 20 iter/s over 60 s',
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
    label: 'Load search',
    caption: 'Finds the highest load that passes, from 5 to 50 iter/s',
    values: {
      minimumRate: '5', maximumRate: '50', durationSeconds: '45', warmupSeconds: '10',
      p95LatencyMs: '250', maximumErrorRatio: '0.01', repetitions: '2', maximumRuns: '20', totalBudgetSeconds: '3600',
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

const stepNames = ['Service and script', 'Load and SLO', 'Review'] as const;
const defaultPreset = starterPresets[0];

type Review = { valid: boolean; errors: string[]; maximumAttemptSeconds: number; reservedAttemptsPerLoad: number };
type ScenarioPage = { items: { id: string; name: string; latestVersion: number }[]; total: number };
type ScriptVersion = { source: string; scenarioId: string; name: string; version: number; sha256: string; approved: boolean };

function maxLiteralScriptTimeoutMs(source: string): number | null {
  let max: number | null = null;
  const pattern = /\btimeout\s*:\s*(?:(\d+)|['"](\d+(?:\.\d{1,3})?)(ms|s)['"])/g;
  for (const match of source.matchAll(pattern)) {
    let ms: number;
    if (match[1] !== undefined) ms = Number(match[1]);
    else {
      const value = Number.parseFloat(match[2]);
      ms = match[3] === 's' ? value * 1000 : value;
    }
    if (Number.isFinite(ms) && ms > 0) max = max === null ? ms : Math.max(max, ms);
  }
  return max;
}

export function ExperimentSettingsForm({
  clone = false,
  onFinalized,
}: {
  clone?: boolean;
  onFinalized: (id: string) => void;
}) {
  const searchParams = useSearchParams();
  const initialDraftId = searchParams.get('draft');
  const initialScenarioId = !initialDraftId ? (searchParams.get('scenario') ?? '') : '';
  const initialScenarioVersion = !initialDraftId ? (searchParams.get('version') ?? '') : '';
  const {
    systems,
    scopedSystems,
    selectedSystem,
    selectedProject,
    loading: systemsLoading,
    error: systemsError,
    refresh: refreshSystems,
  } = useSystemScope();
  const savedNames = useExperimentNames();
  const [step, setStep] = useState(0);
  const [experimentName, setExperimentName] = useState('');
  const stepHeading = useRef<HTMLHeadingElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const dock = useAssistantDock();

  function goToStep(next: number) {
    setStep(next);
    requestAnimationFrame(() => { stepHeading.current?.focus(); stepHeading.current?.scrollIntoView({ block: 'nearest' }); });
  }

  const [review, setReview] = useState<Review>();
  const [error, setError] = useState('');
  const [activePreset, setActivePreset] = useState(initialDraftId ? '' : defaultPreset.id);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Draft>();
  const [values, setValues] = useState<Record<string, string>>(() => (initialDraftId ? {} : { ...defaultPreset.values }));
  const [executionValues, setExecutionValues] = useState<Record<string, string>>(() => (initialDraftId ? {} : { ...defaultPreset.executionValues }));
  const [profile, setProfile] = useState<ProfileValues>(() => (initialDraftId ? profileValues() : { ...defaultPreset.profile, stages: [] }));
  const [slo, setSlo] = useState<SloValues>(() => (initialDraftId ? sloValues() : { ...defaultPreset.slo }));
  const [targetId, setTargetId] = useState('');
  const [selectedTarget, setSelectedTarget] = useState<Target>();
  const [reviewPreviewOpen, setReviewPreviewOpen] = useState(false);
  const [clonedFromName, setClonedFromName] = useState('');
  const preselectedTarget = useRef(false);
  const measurementCustomRef = useRef(false);
  const draftIdRef = useRef<string | undefined>(undefined);
  draftIdRef.current = draft?.id;

  const visibleTargets = selectedProject && scopedSystems.length > 0 ? scopedSystems : systems;

  useEffect(() => {
    if (preselectedTarget.current || draft || targetId || !selectedSystem || initialDraftId) return;
    preselectedTarget.current = true;
    setTargetId(selectedSystem.id);
    setSelectedTarget(selectedSystem);
  }, [draft, targetId, selectedSystem, initialDraftId]);

  const [saved, setSaved] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [scenarioId, setScenarioId] = useState(initialScenarioId);
  const [scenarioVersion, setScenarioVersion] = useState(initialScenarioVersion);
  const lastRouteScenarioRef = useRef(`${initialScenarioId}|${initialScenarioVersion}`);
  const [scenarios, setScenarios] = useState<ScenarioPage>();
  const [scenarioOffset, setScenarioOffset] = useState(0);
  const [scenarioRetry, setScenarioRetry] = useState(0);
  const [scenarioError, setScenarioError] = useState('');
  const [script, setScript] = useState<ScriptVersion>();
  const [scriptError, setScriptError] = useState('');
  const [approved, setApproved] = useState<ScriptVersion>();

  useEffect(() => {
    if (initialDraftId) return;
    const nextKey = `${initialScenarioId}|${initialScenarioVersion}`;
    if (lastRouteScenarioRef.current === nextKey) return;
    lastRouteScenarioRef.current = nextKey;
    setScenarioId(initialScenarioId);
    setScenarioVersion(initialScenarioVersion);
  }, [initialDraftId, initialScenarioId, initialScenarioVersion]);
  const [latestScript, setLatestScript] = useState<ScriptVersion>();

  const listedTarget = visibleTargets.find(item => item.id === targetId);
  const knownTarget = listedTarget ?? systems.find(item => item.id === targetId);
  const resolvedTarget = knownTarget ?? (selectedTarget?.id === targetId ? selectedTarget : undefined);
  const listedScript = scenarios?.items.find(item => item.id === scenarioId);
  const targetName = resolvedTarget?.name;
  const latestApproved = approved?.scenarioId === scenarioId ? approved : undefined;
  const latest = latestScript?.scenarioId === scenarioId ? latestScript : undefined;
  const scriptName = listedScript?.name ?? latest?.name ?? (script?.scenarioId === scenarioId ? script.name : undefined);

  const duration = values.durationSeconds ? Number(values.durationSeconds) : undefined;
  const warmup = values.warmupSeconds !== undefined && values.warmupSeconds !== '' ? Number(values.warmupSeconds) : undefined;
  const measurement = profile.measurementSeconds ? Number(profile.measurementSeconds) : undefined;
  const windowOverflow = duration !== undefined && warmup !== undefined && measurement !== undefined && warmup + measurement > duration;
  const unmeasuredTail = duration !== undefined && warmup !== undefined && measurement !== undefined && warmup + measurement < duration
    ? duration - (warmup + measurement)
    : 0;

  const canPlot = profile.mode === 'SINGLE_RUN' && !!profile.shape && profile.startRate !== ''
    && duration !== undefined && warmup !== undefined && measurement !== undefined
    && duration > 0 && warmup >= 0 && measurement > 0 && warmup + measurement <= duration
    && (profile.shape === 'STEADY' || (profile.stages.length > 0 && profile.stages.every(stage => Number(stage.durationSeconds) > 0 && stage.targetRate !== '')
      && profile.stages.reduce((total, stage) => total + Number(stage.durationSeconds), 0) === duration));

  const reviewedPolicy = step === 2 ? encodeSlo(slo, { p95LatencyMs: Number(values.p95LatencyMs), maximumErrorRatio: Number(values.maximumErrorRatio) }) : null;

  const sloDone = Boolean(
    slo.latencyPercentile && values.p95LatencyMs && values.maximumErrorRatio !== undefined && values.maximumErrorRatio !== ''
    && slo.throughputChoice && slo.resourceChoice,
  );
  const loadDone = Boolean(
    profile.mode && profile.shape && profile.measurementSeconds
    && values.minimumRate && values.maximumRate && values.durationSeconds
    && values.warmupSeconds !== undefined && values.warmupSeconds !== ''
    && values.repetitions && values.maximumRuns && values.totalBudgetSeconds && !windowOverflow,
  );
  const executionDone = executionFields
    .filter(([key]) => key !== 'precisionIterationsPerSecond' || profile.mode !== 'SINGLE_RUN')
    .every(([key]) => executionValues[key] !== undefined && executionValues[key] !== '');

  const stepDone = [
    Boolean(targetId && scenarioId && scenarioVersion),
    Boolean(sloDone && loadDone && executionDone),
    Boolean(draft && !dirty),
  ];

  const attemptCeiling = duration !== undefined && executionValues.startupTimeoutSeconds && executionValues.gracefulStopSeconds
    ? duration + Number(executionValues.startupTimeoutSeconds) + Number(executionValues.gracefulStopSeconds)
    : undefined;

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setScenarios(undefined); setScenarioError('');
    void api<ScenarioPage>(`/api/scenarios?offset=${scenarioOffset}&limit=12`, { signal: controller.signal })
      .then(value => { if (active) setScenarios(value); })
      .catch(reason => { if (active && !controller.signal.aborted) setScenarioError(reason.message); });
    return () => { active = false; controller.abort(); };
  }, [scenarioOffset, scenarioRetry]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setScript(undefined); setScriptError('');
    setApproved(undefined);
    if (scenarioId) {
      void api<ScriptVersion>(`/api/scenarios/${encodeURIComponent(scenarioId)}/latest-approved`, { signal: controller.signal })
        .then(value => {
          if (!active || !value.approved || value.scenarioId !== scenarioId) return;
          setApproved(value);
          if (!scenarioVersion) setScenarioVersion(String(value.version));
        })
        .catch(() => { /* No verified upgrade available. Keep the pinned version. */ });
    }
    if (scenarioId && Number.isInteger(Number(scenarioVersion)) && Number(scenarioVersion) > 0) {
      void api<ScriptVersion>(`/api/scenarios/${encodeURIComponent(scenarioId)}/versions/${encodeURIComponent(scenarioVersion)}`, { signal: controller.signal })
        .then(value => { if (active) setScript(value); })
        .catch(reason => { if (active && !controller.signal.aborted) setScriptError(reason.message); });
    }
    return () => { active = false; controller.abort(); };
  }, [scenarioId, scenarioVersion]);

  useEffect(() => {
    if (!targetId || knownTarget) return;
    let active = true;
    const controller = new AbortController();
    void api<Target>(`/api/targets/${encodeURIComponent(targetId)}`, { signal: controller.signal })
      .then(value => { if (active && value.id === targetId) setSelectedTarget(value); })
      .catch(() => {});
    return () => { active = false; controller.abort(); };
  }, [targetId, knownTarget]);

  useEffect(() => {
    if (!scenarioId || !scenarios || listedScript) return;
    let active = true;
    const controller = new AbortController();
    void api<ScriptVersion>(`/api/scenarios/${encodeURIComponent(scenarioId)}`, { signal: controller.signal })
      .then(value => { if (active && value.scenarioId === scenarioId) setLatestScript(value); })
      .catch(() => {});
    return () => { active = false; controller.abort(); };
  }, [scenarioId, scenarios, listedScript]);

  useEffect(() => {
    if (!initialDraftId) return;
    if (!clone && draftIdRef.current === initialDraftId) return;
    let active = true;
    const controller = new AbortController();
    setBusy(true);
    void api<Draft>(`/api/experiments/drafts/${encodeURIComponent(initialDraftId)}`, { signal: controller.signal })
      .then(value => {
        if (!active) return;
        const resolvedName = value.displayName?.trim() || savedNames[value.id] || '';
        if (clone) {
          setDraft(undefined);
          setClonedFromName(resolvedName || 'previous draft');
          setExperimentName(resolvedName ? `${resolvedName} (copy)` : '');
          setDirty(true);
        } else {
          setDraft(value);
          setClonedFromName('');
          if (resolvedName) setExperimentName(resolvedName);
          setDirty(false);
        }
        setTargetId(value.targetId);
        setScenarioId(value.scenarioId ?? ''); setScenarioVersion(value.scenarioVersion ? String(value.scenarioVersion) : '');
        setValues(Object.fromEntries(Object.entries(value.settings).map(([key, number]) => [key, String(number)])));
        setExecutionValues(Object.fromEntries(Object.entries(value.executionBounds ?? {}).map(([key, number]) => [key, number == null ? '' : String(number)])));
        const nextProfile = profileValues(value.loadProfile);
        setProfile(nextProfile);
        const dur = Number(value.settings.durationSeconds);
        const warm = Number(value.settings.warmupSeconds);
        const meas = Number(nextProfile.measurementSeconds);
        measurementCustomRef.current = Number.isFinite(dur) && Number.isFinite(warm) && Number.isFinite(meas) && meas !== dur - warm;
        setSlo(sloValues(value.sloPolicy));
      })
      .catch(reason => { if (active && !controller.signal.aborted) setError(reason.message); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; controller.abort(); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialDraftId, clone]);

  function syncMeasurementForTiming(nextDurationRaw: string | undefined, nextWarmupRaw: string | undefined) {
    if (measurementCustomRef.current) return;
    const nextDuration = nextDurationRaw ? Number(nextDurationRaw) : NaN;
    const nextWarmup = nextWarmupRaw !== undefined && nextWarmupRaw !== '' ? Number(nextWarmupRaw) : NaN;
    if (Number.isFinite(nextDuration) && Number.isFinite(nextWarmup) && nextDuration > nextWarmup) {
      setProfile(previous => ({ ...previous, measurementSeconds: String(Math.max(1, nextDuration - nextWarmup)) }));
    }
  }

  function applyPreset(preset: Preset) {
    setValues({ ...preset.values });
    setExecutionValues({ ...preset.executionValues });
    setProfile({ ...preset.profile, stages: preset.profile.stages.map(s => ({ ...s })) });
    const dur = Number(preset.values.durationSeconds);
    const warm = Number(preset.values.warmupSeconds);
    const meas = Number(preset.profile.measurementSeconds);
    measurementCustomRef.current = Number.isFinite(dur) && Number.isFinite(warm) && Number.isFinite(meas) && meas !== dur - warm;
    setSlo({ ...preset.slo });
    setActivePreset(preset.id);
    setDirty(true); setSaved(false); setReview(undefined); setError('');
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
    const controls = form.current.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-setup-step="1"] :is(input, select)');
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
    const nextValues = { ...values, ...selected(fields) };
    setValues(nextValues);
    setExecutionValues(previous => ({ ...previous, ...selected(executionFields) }));
    if (loadProfile) {
      setProfile(profileValues(loadProfile));
      const dur = Number(nextValues.durationSeconds);
      const warm = Number(nextValues.warmupSeconds);
      measurementCustomRef.current = Number.isFinite(dur) && Number.isFinite(warm) && loadProfile.measurementSeconds !== dur - warm;
    } else if (proposed.measurementSeconds) {
      setProfile(previous => ({ ...previous, measurementSeconds: proposed.measurementSeconds }));
      const dur = Number(nextValues.durationSeconds);
      const warm = Number(nextValues.warmupSeconds);
      measurementCustomRef.current = Number.isFinite(dur) && Number.isFinite(warm) && Number(proposed.measurementSeconds) !== dur - warm;
    }
    if (proposed.latencyPercentile) setSlo(previous => ({ ...previous, latencyPercentile: `P${proposed.latencyPercentile}` }));
    setActivePreset('');
    setDirty(true); setSaved(false); setReview(undefined); setError('');
    dock.close();
  }

  const readRef = useRef(settingsSnapshot);
  readRef.current = settingsSnapshot;
  const applyRef = useRef(applySettings);
  applyRef.current = applySettings;

  const settingsBridge = useMemo(() => ({
    kind: 'settings' as const,
    title: 'Suggest settings',
    read: () => readRef.current(),
    apply: (changes: SettingsChange[], nextProfile?: LoadProfile) => applyRef.current(changes, nextProfile),
    labels: settingsLabels,
    disabled: busy || reviewBusy,
  }), [busy, reviewBusy]);
  useAssistantPageBridge(settingsBridge);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (reviewBusy) return;
    const invalid = Array.from(event.currentTarget.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, select, textarea')).find(control => !control.checkValidity());
    if (invalid) {
      const section = invalid.closest<HTMLElement>('[data-setup-step]');
      invalid.closest('details')?.setAttribute('open', '');
      setError('Complete the highlighted field.');
      if (section) goToStep(Number(section.dataset.setupStep));
      requestAnimationFrame(() => invalid.reportValidity());
      return;
    }
    const effective = effectiveSettings(event.currentTarget);
    const save = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'save';
    setBusy(true); setError(''); setReview(undefined); setSaved(false);
    try {
      if (save) {
        const cleanedName = experimentName.trim() || null;
        const value = await mutate<Draft>(draft ? `/api/experiments/drafts/${draft.id}` : '/api/experiments/drafts', draft ? 'PUT' : 'POST',
          { targetId, displayName: cleanedName, ...effective, revision: draft?.revision, scenarioId: scenarioId || null, scenarioVersion: scenarioVersion ? Number(scenarioVersion) : null });
        if (cleanedName) setCustomRecordName(value.id, cleanedName);
        else if (draft?.id) setCustomRecordName(value.id, '');
        draftIdRef.current = value.id;
        setDraft(value); setClonedFromName(''); setSaved(true); setDirty(false);
        window.history.replaceState(null, '', `/experiments/new/?draft=${encodeURIComponent(value.id)}`);
      } else {
        setReview(await mutate<Review>('/api/experiments/settings/validate-effective', 'POST', effective));
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Cannot check these settings.');
    } finally {
      setBusy(false);
    }
  }

  const primaryFieldKeys = profile.mode === 'ADAPTIVE_LOAD'
    ? new Set(['durationSeconds', 'warmupSeconds', 'minimumRate', 'maximumRate'])
    : new Set(['durationSeconds', 'warmupSeconds']);

  const advancedFieldKeys = fields.filter(([key]) =>
    key !== 'p95LatencyMs' && key !== 'maximumErrorRatio' && !primaryFieldKeys.has(key));

  const advancedExecutionFields = executionFields.filter(([key]) =>
    !(key === 'precisionIterationsPerSecond' && (profile.mode === 'SINGLE_RUN' || profile.mode === 'ADAPTIVE_LOAD')));

  return <>
    <PageHeading
      title={experimentName.trim() || 'New experiment'}
      breadcrumbs={[
        { label: 'Experiments', href: '/experiments/' },
      ]}
      actions={<>
        {draft && dirty && <StatusBadge>Unsaved changes</StatusBadge>}
        {step === 1 && !dock.visible && <Button variant="secondary" disabled={busy || reviewBusy} onClick={() => dock.openPageAction()}>Suggest settings with AI</Button>}
      </>}
    />

    <nav className={styles.stepperBar} aria-label="Setup steps">
      {stepNames.map((name, index) => (
        <button key={name} type="button" className={styles.stepPill}
          aria-current={step === index ? 'step' : undefined}
          data-complete={stepDone[index]}
          onClick={() => goToStep(index)}>
          {name}{stepDone[index]
            ? <Icon name="check" width={14} height={14} role="img" aria-hidden={undefined} aria-label="Done" />
            : <span className={styles.stepMark} />}
        </button>
      ))}
    </nav>

    <div className={styles.builderSingle}>
      <div className={styles.builderMain}>
        {clonedFromName && !draft && (
          <p className={styles.targetCaption}>Copied from {clonedFromName}</p>
        )}
        {step === 1 && (
          <section className={styles.presetBar} aria-label="Presets">
            <div className={styles.presetButtons}>
              {starterPresets.map(preset => (
                <button
                  key={preset.id}
                  type="button"
                  className={styles.presetBtn}
                  aria-pressed={activePreset === preset.id}
                  disabled={busy || reviewBusy}
                  onClick={() => applyPreset(preset)}
                >
                  <strong>{preset.label}</strong>
                  <span>{preset.caption}</span>
                </button>
              ))}
            </div>
          </section>
        )}

        <form ref={form} noValidate className={step === 2 ? `${styles.form} ${styles.reviewForm}` : styles.form}
          onSubmit={event => { if (step !== 2) { event.preventDefault(); goToStep(step + 1); } else void submit(event); }}
          onChange={() => { setReview(undefined); setError(''); setSaved(false); setDirty(true); setActivePreset(''); }}>
          {step < 2 && (
            <h2 ref={stepHeading} tabIndex={-1} className={styles.srOnly}>{stepNames[step]}</h2>
          )}

          <div className={styles.formBody}>
            <div data-setup-step={0} hidden={step !== 0}>
              <fieldset disabled={busy || reviewBusy} className={styles.fields}>
                <legend>Choose a service and approved script</legend>

                <div className={styles.subGroup}>
                  <TextField
                    id="experiment-display-name"
                    label="Name"
                    value={experimentName}
                    maxLength={120}
                    placeholder="Catalog peak load"
                    onChange={event => {
                      setExperimentName(event.target.value);
                      if (draft) setCustomRecordName(draft.id, event.target.value);
                    }}
                  />
                </div>

                <div className={styles.subGroup}>
                  <div className={styles.selectField}>
                    <label htmlFor="experiment-system">Service</label>
                    <select id="experiment-system" value={targetId} onChange={event => setTargetId(event.target.value)}>
                      <option value="">Choose a service</option>
                      {targetId && !listedTarget && <option value={targetId}>{targetName ?? 'Selected service'}</option>}
                      {visibleTargets.map(target => <option key={target.id} value={target.id}>{target.name}</option>)}
                    </select>
                  </div>
                                    {systemsError && <>
                    <Notice title="Cannot load services" tone="error">{systemsError}</Notice>
                    <div><Button variant="secondary" onClick={refreshSystems}>Try again</Button></div>
                  </>}
                  {!systemsError && (
                    <p className={styles.targetCaption}>
                      <code>{resolvedTarget?.baseUrl ?? '\u00a0'}</code>
                    </p>
                  )}
                </div>

                <div className={styles.subGroup}>
                  <div className={styles.selectField}>
                    <label htmlFor="experiment-scenario">Script</label>
                    <select id="experiment-scenario" value={scenarioId} onChange={event => {
                      setScenarioId(event.target.value);
                      setScenarioVersion(String(scenarios?.items.find(item => item.id === event.target.value)?.latestVersion ?? ''));
                    }}>
                      <option value="">Choose a script</option>
                      {scenarioId && !listedScript && <option value={scenarioId}>{scriptName ?? 'Selected script'}</option>}
                      {scenarios?.items.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                    </select>
                  </div>
                  {scenarioError && <>
                    <Notice title="Cannot load scripts" tone="error">{scenarioError}</Notice>
                    <div><Button variant="secondary" onClick={() => setScenarioRetry(value => value + 1)}>Try again</Button></div>
                  </>}
                  {scenarios && scenarios.total > 12 && (
                    <div className={styles.pagerRow}>
                      <Button variant="secondary" disabled={!scenarioOffset} onClick={() => setScenarioOffset(value => Math.max(0, value - 12))}>Previous scripts</Button>
                      <Button variant="secondary" disabled={scenarioOffset + 12 >= scenarios.total} onClick={() => setScenarioOffset(value => value + 12)}>Next scripts</Button>
                    </div>
                  )}
                  {scriptError && <Notice title="Cannot load script" tone="error">{scriptError}</Notice>}
                  {script && (
                    <div className={styles.selectionPreview}>
                      <span>Version {script.version}</span>
                      {latestApproved && (
                        <div>
                          {latestApproved.version !== script.version && (
                            <details>
                              <summary>Compare with approved version {latestApproved.version}</summary>
                              <pre className={styles.diffPre}>
                                {changedScriptLines(script.source, latestApproved.source)}
                              </pre>
                            </details>
                          )}
                        </div>
                      )}
                      <div className={styles.previewBadges}>
                        {!script.approved && <StatusBadge tone="warning">Not approved</StatusBadge>}
                        {latestApproved && latestApproved.version !== script.version && (
                          <Button
                            variant="secondary"
                            onClick={() => {
                              setScenarioVersion(String(latestApproved.version));
                              setDirty(true); setSaved(false); setReview(undefined);
                            }}
                          >
                            Use version {latestApproved.version}
                          </Button>
                        )}
                        <Link className={styles.inlineLink} href={`/scenarios/editor/?id=${encodeURIComponent(script.scenarioId)}`}>
                          Edit script
                        </Link>
                      </div>
                    </div>
                  )}
                  {!script && (
                    <div>
                      <Link className={styles.inlineLink} href={scenarioId ? `/scenarios/editor/?id=${encodeURIComponent(scenarioId)}` : '/scenarios/'}>
                        {scenarioId ? 'Edit script' : 'View scripts'}
                      </Link>
                    </div>
                  )}
                </div>
              </fieldset>
            </div>

            <div data-setup-step={1} hidden={step !== 1}>
              <fieldset disabled={busy || reviewBusy} className={styles.fields}>
                <legend>Load profile, SLO, and execution limits</legend>

                <div className={styles.loadColumns}>
                <div className={styles.subGroup}>
                  <LoadProfileEditor value={profile}
                    durationSeconds={duration}
                    onSyncDuration={seconds => {
                      const nextDur = String(seconds);
                      setValues(previous => ({ ...previous, durationSeconds: nextDur }));
                      syncMeasurementForTiming(nextDur, values.warmupSeconds);
                      setDirty(true); setSaved(false); setReview(undefined);
                    }}
                    onChange={value => {
                      if (value.measurementSeconds !== profile.measurementSeconds) {
                        const expected = duration !== undefined && warmup !== undefined ? duration - warmup : undefined;
                        measurementCustomRef.current = expected === undefined || Number(value.measurementSeconds) !== expected;
                      }
                      setProfile(value); setDirty(true); setSaved(false); setReview(undefined);
                    }}>
                    {fields.filter(([key]) => primaryFieldKeys.has(key)).map(([key, label, min, max, fieldStep]) => (
                      <TextField key={key} id={key} name={key} label={label} type="number" required min={min} max={max} step={fieldStep}
                        value={values[key] ?? ''} onChange={event => {
                          const nextVal = event.target.value;
                          setValues(previous => ({ ...previous, [key]: nextVal }));
                          if (key === 'durationSeconds') syncMeasurementForTiming(nextVal, values.warmupSeconds);
                          if (key === 'warmupSeconds') syncMeasurementForTiming(values.durationSeconds, nextVal);
                        }} />
                    ))}
                    {profile.mode === 'ADAPTIVE_LOAD' && (
                      <TextField id="precisionIterationsPerSecond" name="precisionIterationsPerSecond" label="Search precision (iter/s)"
                        type="number" required min={1} max={10000} step={1}
                        value={executionValues.precisionIterationsPerSecond ?? ''}
                        onChange={event => setExecutionValues(previous => ({ ...previous, precisionIterationsPerSecond: event.target.value }))} />
                    )}
                  </LoadProfileEditor>
                  {draft && !draft.loadProfile && (
                    <Notice title="Load profile needed">Choose a load profile and save the draft.</Notice>
                  )}

                  {windowOverflow ? (
                    <div><StatusBadge tone="danger">Warm-up and measurement are longer than the test</StatusBadge></div>
                  ) : unmeasuredTail > 0 && (
                    <div><StatusBadge tone="warning">The last {unmeasuredTail} s are not measured</StatusBadge></div>
                  )}
                </div>

                <div className={styles.loadSide}>
                  {step === 1 && canPlot && duration !== undefined && warmup !== undefined && (
                    <div className={styles.livePreviewBox}>
                      <ProfilePreview profile={encodeProfile(profile, duration)} durationSeconds={duration} warmupSeconds={warmup} />
                    </div>
                  )}
                <div className={styles.subGroup}>
                  <SloPolicyEditor value={slo} onChange={value => { setSlo(value); setDirty(true); setSaved(false); setReview(undefined); }}
                    latencyThreshold={values.p95LatencyMs ?? ''} errorRatio={values.maximumErrorRatio ?? ''}
                    onLatency={value => setValues(previous => ({ ...previous, p95LatencyMs: value }))}
                    onError={value => setValues(previous => ({ ...previous, maximumErrorRatio: value }))} />
                  {draft && !draft.sloPolicy && (
                    <Notice title="SLO needed">Choose a percentile and save the draft.</Notice>
                  )}
                  {draft?.sloPolicy && draft.sloPolicy.resourceConditions == null && (
                    <Notice title="CPU and memory SLO needed">Choose a limit or None, then save the draft.</Notice>
                  )}
                </div>

                <details className={styles.inlineDisclosure} open={Boolean(draft && !draft.executionBounds)}>
                  <summary>
                    Limits
                  </summary>
                  <div className={styles.disclosureBody}>
                    {draft && !draft.executionBounds && (
                      <Notice title="Limits needed">Fill these in and save the draft.</Notice>
                    )}
                    <div className={styles.boundFields}>
                      {advancedFieldKeys.map(([key, label, min, max, fieldStep]) => (
                        <TextField key={key} id={key} name={key} label={key === 'repetitions' && profile.mode === 'ADAPTIVE_LOAD' ? 'Matching results per load' : label} type="number" required min={min} max={max} step={fieldStep}
                          value={values[key] ?? ''} onChange={event => setValues(previous => ({ ...previous, [key]: event.target.value }))} />
                      ))}
                      {advancedExecutionFields.map(([key, label, min, max]) => (
                        key === 'workerCount' ? (
                          <input key={key} type="hidden" name="workerCount" value={executionValues[key] || '1'} />
                        ) : (
                          <TextField key={key} id={key} name={key} label={label} type="number" required min={min} max={max} step={1}
                            value={executionValues[key] ?? ''} onChange={event => setExecutionValues(previous => ({ ...previous, [key]: event.target.value }))} />
                        )
                      ))}
                    </div>
                  </div>
                </details>
                </div>
                </div>
              </fieldset>
            </div>

            {reviewedPolicy && (
              <div className={summary.stack}>
                <h2 ref={stepHeading} tabIndex={-1} className={styles.srOnly}>Review</h2>
                <div className={styles.reviewActionBar}>
                  <div className={summary.actions}>
                    <Button type="submit" variant="secondary" disabled={busy || reviewBusy}>Check settings</Button>
                    <Button type="submit" variant={dirty || !draft ? 'primary' : 'secondary'} name="action" value="save" busy={busy} disabled={reviewBusy || !targetId}>Save draft</Button>
                  </div>
                </div>

                {!reviewPreviewOpen && (
                  <>
                    <SloSummary percentile={slo.latencyPercentile} latency={values.p95LatencyMs} errorRatio={values.maximumErrorRatio}
                      throughputKind={reviewedPolicy.throughputKind} throughput={slo.minimumThroughputRps}
                      throughputEmpty={slo.throughputChoice === 'NONE' ? undefined : 'Not entered'}
                      resources={reviewedPolicy.resourceConditions} resourceEmpty={slo.resourceChoice === 'NONE' ? undefined : 'Not entered'}
                      edit={<Button variant="secondary" disabled={busy || reviewBusy} onClick={() => goToStep(1)}>Edit</Button>} />

                    <LoadSummary profile={canPlot ? encodeProfile(profile, duration!) : null} duration={duration} warmup={warmup}
                      edit={<Button variant="secondary" disabled={busy || reviewBusy} onClick={() => goToStep(1)}>Edit</Button>} rows={[
                        ['Test mode', profile.mode === 'SINGLE_RUN' ? 'Single run' : profile.mode === 'ADAPTIVE_LOAD' ? 'Load search' : 'Not selected'],
                        ['Load shape', profile.shape ? humanize(profile.shape) : 'Not selected'],
                        ...(profile.mode === 'ADAPTIVE_LOAD' ? [] : [[profile.shape === 'STEADY' ? 'Rate' : 'Starting rate', profile.startRate ? `${profile.startRate} iter/s` : 'Not entered'] as [string, string]]),
                        ...(profile.mode === 'ADAPTIVE_LOAD' ? [['Load range', values.minimumRate && values.maximumRate ? `${values.minimumRate} to ${values.maximumRate} iter/s` : 'Not entered'] as [string, string]] : []),
                        ['Duration', duration !== undefined ? `${duration} s` : 'Not entered'],
                        ['Measured', measurement !== undefined && warmup !== undefined
                          ? `${warmup} to ${warmup + measurement} s`
                          : 'Not entered'],
                      ]} />

                    <section className={summary.section} aria-label="Service and script">
                      <div className={summary.sectionHead}>
                        <div className={summary.sectionTitleRow}>
                          <h3>Service and script</h3>
                        </div>
                        <Button variant="secondary" disabled={busy || reviewBusy} onClick={() => goToStep(0)}>Edit</Button>
                      </div>
                      <div className={summary.sectionBody}>
                        <SummaryRows rows={[
                          ['Service', targetName ?? (targetId ? 'Selected service' : 'Not selected')],
                          ['Script', scriptName ?? 'Not selected'],
                        ]} />
                        {(() => {
                          const scriptMax = script ? maxLiteralScriptTimeoutMs(script.source) : null;
                          const bound = Number(executionValues.requestTimeoutMs);
                          if (scriptMax !== null && Number.isFinite(bound) && bound > 0 && scriptMax > bound) {
                            return (
                              <Notice title="The script waits longer than this experiment allows" tone="error">
                                The script&apos;s timeout is {scriptMax} ms and the request timeout here is {bound} ms. Raise the request timeout under Limits, or shorten the script&apos;s.
                              </Notice>
                            );
                          }
                          return null;
                        })()}
                      </div>
                    </section>

                    <details className={summary.more}>
                      <summary>Limits</summary>
                      <div className={summary.moreBody}>
                        <SummaryRows rows={[
                          ...fields.filter(([key]) => ['repetitions', 'maximumRuns', 'totalBudgetSeconds'].includes(key)).map(([key, label]): [string, string | undefined] => [label, values[key] || undefined]),
                          ...executionFields.filter(([key]) => key !== 'precisionIterationsPerSecond' || profile.mode !== 'SINGLE_RUN').map(([key, label]): [string, string | undefined] => [label, executionValues[key] || undefined]),
                        ]} />
                        <div className={summary.actions}>
                          <Button variant="secondary" disabled={busy || reviewBusy} onClick={() => goToStep(1)}>Edit limits</Button>
                        </div>
                      </div>
                    </details>
                  </>
                )}
              </div>
            )}

            {error && <Notice title="Settings need attention" tone="error">{error}</Notice>}
            {review && (review.valid
              ? <p className={styles.targetCaption} role="status">Settings are valid. Each run takes up to {review.maximumAttemptSeconds} s.</p>
              : <Notice title="Settings need attention" tone="error">{review.errors.join(' ')}</Notice>)}
          </div>

          <div className={styles.stepActions}>
            {step > 0 ? (
              <Button variant="secondary" disabled={busy || reviewBusy} onClick={() => goToStep(step - 1)}>
                Back
              </Button>
            ) : <span />}
            <div className={styles.stepActionRight}>
              {draft && dirty && <a className={styles.inlineLink} href={`/experiments/new/?draft=${encodeURIComponent(draft.id)}`}>Discard changes</a>}
              {step < 2 && (
                <Button disabled={busy || reviewBusy} onClick={() => goToStep(step + 1)}>
                  {step === 0 ? 'Set load and SLO' : 'Review experiment'}
                </Button>
              )}
            </div>
          </div>
        </form>

        <div hidden={step !== 2}>
          {draft && (
            <ExperimentReview
              draft={draft}
              dirty={dirty || busy}
              onFinalized={onFinalized}
              onBusyChange={setReviewBusy}
              onPreviewChange={setReviewPreviewOpen}
            />
          )}
        </div>
      </div>

    </div>
  </>;
}
