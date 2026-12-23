'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useAssistantDock, useAssistantPageBridge } from '../../components/assistant-dock';
import { Button, Notice, TextField } from '../../components/form-controls';
import { PageHeading, StatusBadge } from '../../components/console-ui';
import { Icon, type IconName } from '../../components/icon';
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
  ['warmupSeconds', 'Warm-up excluded (s)', 0, 3599, 1],
  ['p95LatencyMs', 'Max latency (ms)', 1, 600000, 1],
  ['maximumErrorRatio', 'Max error rate (%)', 0, 1, 0.001],
  ['repetitions', 'Repetitions per load', 1, 20, 1],
  ['maximumRuns', 'Max total attempts', 1, 100, 1],
  ['totalBudgetSeconds', 'Total time budget (s)', 1, 86400, 1],
] as const;

const executionFields = [
  ['precisionIterationsPerSecond', 'Search precision (iter/s)', 1, 10000],
  ['preAllocatedVUs', 'Preallocated VUs', 1, 1000],
  ['maximumVUs', 'Max VUs', 1, 1000],
  ['workerCount', 'Workers (single worker)', 1, 1],
  ['generatorCpuMillicores', 'Generator CPU limit (mCPU)', 50, 4000],
  ['generatorMemoryMiB', 'Generator memory limit (MiB)', 64, 4096],
  ['requestTimeoutMs', 'Per-request timeout (ms)', 1, 120000],
  ['startupTimeoutSeconds', 'Worker startup timeout (s)', 1, 300],
  ['gracefulStopSeconds', 'Graceful stop allowance (s)', 0, 60],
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
    caption: '5–50 iter/s · step 5 · best of 3',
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

const stepNames = ['Service & script', 'Load & SLO', 'Review & save'] as const;
const stepIcons: IconName[] = ['server', 'sliders', 'checkCircle'];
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
      setError(reason instanceof Error ? reason.message : 'Cannot validate settings.');
    } finally {
      setBusy(false);
    }
  }

  const errorPercentText = values.maximumErrorRatio && Number.isFinite(Number(values.maximumErrorRatio))
    ? `${Number((Number(values.maximumErrorRatio) * 100).toPrecision(12))}%`
    : undefined;

  const readyCount = stepDone.slice(0, 2).filter(Boolean).length;
  const showAside = step < 2 && !dock.visible;

  const primaryFieldKeys = profile.mode === 'ADAPTIVE_LOAD'
    ? new Set(['durationSeconds', 'warmupSeconds', 'minimumRate', 'maximumRate'])
    : new Set(['durationSeconds', 'warmupSeconds']);

  const advancedFieldKeys = fields.filter(([key]) =>
    key !== 'p95LatencyMs' && key !== 'maximumErrorRatio' && !primaryFieldKeys.has(key));

  const advancedExecutionFields = executionFields.filter(([key]) =>
    !(key === 'precisionIterationsPerSecond' && (profile.mode === 'SINGLE_RUN' || profile.mode === 'ADAPTIVE_LOAD')));

  return <>
    <PageHeading
      title={experimentName.trim() || (draft ? 'Edit experiment draft' : 'Configure experiment')}
      description={draft && targetName ? targetName : undefined}
      breadcrumbs={[
        { label: 'Experiments', href: '/experiments/' },
        { label: draft ? 'Edit draft' : 'Configure experiment' },
      ]}
      actions={draft && (
        <StatusBadge tone={dirty ? 'warning' : 'success'}>{dirty ? 'Unsaved edits' : 'Draft saved'}</StatusBadge>
      )}
    />

    <nav className={styles.stepperBar} aria-label="Setup steps">
      {stepNames.map((name, index) => (
        <button key={name} type="button" className={styles.stepPill}
          aria-current={step === index ? 'step' : undefined}
          data-complete={stepDone[index]}
          onClick={() => goToStep(index)}>
          <span className={styles.stepIndex}>
            {stepDone[index] && step !== index ? <Icon name="check" width={12} height={12} /> : index + 1}
          </span>
          <span className={styles.stepLabel}>{name}</span>
        </button>
      ))}
    </nav>

    <div className={showAside ? styles.builderGrid : styles.builderSingle}>
      <div className={styles.builderMain}>
        {clonedFromName && !draft && (
          <Notice title="Starting from saved settings">
            Loaded values from {clonedFromName} into a new unsaved draft. Historical runs and snapshots will keep their original settings and names.
          </Notice>
        )}
        {step === 1 && (
          <section className={styles.presetBar} aria-label="Editable starter presets">
            <div className={styles.presetHeader}>
              <strong>Starter presets</strong>
            </div>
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
            <div className={styles.stepTitleRow}>
              <div className={styles.stepTitleLeft}>
                <Icon name={stepIcons[step]} width={16} height={16} />
                <h2 ref={stepHeading} tabIndex={-1} className={styles.stepHeading}>{stepNames[step]}</h2>
              </div>
              <span className={styles.stepCounter}>Step {step + 1} of {stepNames.length}</span>
            </div>
          )}

          <div className={styles.formBody}>
            <div data-setup-step={0} hidden={step !== 0}>
              <fieldset disabled={busy || reviewBusy} className={styles.fields}>
                <legend>Choose a service and approved script</legend>

                <div className={styles.subGroup}>
                  <TextField
                    id="experiment-display-name"
                    label="Experiment name (optional)"
                    value={experimentName}
                    maxLength={120}
                    placeholder="e.g. Catalog peak capacity check"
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
                      {visibleTargets.map(target => <option key={target.id} value={target.id}>{target.name} ({humanize(target.environment)})</option>)}
                    </select>
                  </div>
                  {systemsLoading && visibleTargets.length === 0 && !systemsError && <p role="status">Loading services…</p>}
                  {systemsError && <>
                    <Notice title="Cannot load services" tone="error">{systemsError}</Notice>
                    <div><Button onClick={refreshSystems}>Retry services</Button></div>
                  </>}
                  {resolvedTarget && (
                    <p className={styles.targetCaption}>
                      <code>{resolvedTarget.baseUrl}</code>
                      <span>·</span>
                      <code>{resolvedTarget.namespace} / {resolvedTarget.deployment} / {resolvedTarget.container}</code>
                    </p>
                  )}
                </div>

                <div className={styles.subGroup}>
                  <div className={styles.selectField}>
                    <label htmlFor="experiment-scenario">k6 script</label>
                    <select id="experiment-scenario" value={scenarioId} onChange={event => {
                      setScenarioId(event.target.value);
                      setScenarioVersion(String(scenarios?.items.find(item => item.id === event.target.value)?.latestVersion ?? ''));
                    }}>
                      <option value="">Choose a script (required to finalize)</option>
                      {scenarioId && !listedScript && <option value={scenarioId}>{scriptName ?? 'Selected script'}</option>}
                      {scenarios?.items.map(item => <option key={item.id} value={item.id}>{item.name} · v{item.latestVersion}</option>)}
                    </select>
                  </div>
                  {!scenarios && !scenarioError && <p role="status">Loading scripts…</p>}
                  {scenarioError && <>
                    <Notice title="Cannot load scripts" tone="error">{scenarioError}</Notice>
                    <div><Button onClick={() => setScenarioRetry(value => value + 1)}>Retry scripts</Button></div>
                  </>}
                  {scenarios && scenarios.total > 12 && (
                    <div className={styles.pagerRow}>
                      <Button variant="secondary" disabled={!scenarioOffset} onClick={() => setScenarioOffset(value => Math.max(0, value - 12))}>Previous</Button>
                      <Button variant="secondary" disabled={scenarioOffset + 12 >= scenarios.total} onClick={() => setScenarioOffset(value => value + 12)}>Next</Button>
                    </div>
                  )}
                  {scriptError && <Notice title="Cannot load script" tone="error">{scriptError}</Notice>}
                  {script && (
                    <div className={styles.selectionPreview}>
                      <strong>{script.name} · Pinned v{script.version}</strong>
                      {latestApproved && (
                        <div>
                          Latest approved v{latestApproved.version}
                          {latestApproved.version !== script.version && (
                            <details>
                              <summary>Review source changes from v{script.version} to v{latestApproved.version}</summary>
                              <pre className={styles.diffPre}>
                                {changedScriptLines(script.source, latestApproved.source)}
                              </pre>
                            </details>
                          )}
                        </div>
                      )}
                      <div className={styles.previewBadges}>
                        <StatusBadge tone={script.approved ? 'success' : 'warning'}>
                          {script.approved ? 'Approved' : 'Needs approval'}
                        </StatusBadge>
                        {latestApproved && latestApproved.version !== script.version && (
                          <Button
                            variant="secondary"
                            onClick={() => {
                              setScenarioVersion(String(latestApproved.version));
                              setDirty(true); setSaved(false); setReview(undefined);
                            }}
                          >
                            Use approved v{latestApproved.version}
                          </Button>
                        )}
                        <Link className={styles.inlineLink} href={`/scenarios/editor/?id=${encodeURIComponent(script.scenarioId)}`}>
                          Open editor <Icon name="arrow" width={13} height={13} />
                        </Link>
                      </div>
                    </div>
                  )}
                  {!script && (
                    <div>
                      <Link className={styles.inlineLink} href={scenarioId ? `/scenarios/editor/?id=${encodeURIComponent(scenarioId)}` : '/scenarios/'}>
                        Create or approve a script <Icon name="arrow" width={13} height={13} />
                      </Link>
                    </div>
                  )}
                </div>
              </fieldset>
            </div>

            <div data-setup-step={1} hidden={step !== 1}>
              <fieldset disabled={busy || reviewBusy} className={styles.fields}>
                <legend>Load profile, SLO, and execution limits</legend>

                <div className={styles.subGroup}>
                  {step === 1 && canPlot && duration !== undefined && warmup !== undefined && (
                    <div className={styles.livePreviewBox}>
                      <ProfilePreview profile={encodeProfile(profile, duration)} durationSeconds={duration} warmupSeconds={warmup} />
                    </div>
                  )}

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
                    }} />
                  {draft && !draft.loadProfile && (
                    <Notice title="Load profile needed">Choose and save an explicit load profile before reviewing this draft.</Notice>
                  )}

                  <div className={styles.subGroupHead}>
                    <h3>Timing{profile.mode === 'ADAPTIVE_LOAD' ? ' & search bounds' : ''}</h3>
                    {duration !== undefined && warmup !== undefined && measurement !== undefined && (
                      <span className={styles.mathPill} data-tone={windowOverflow ? 'danger' : unmeasuredTail > 0 ? 'warning' : 'success'}>
                        {windowOverflow
                          ? `Warm-up (${warmup} s) + window (${measurement} s) exceeds duration (${duration} s)`
                          : unmeasuredTail > 0
                            ? `Measured: ${warmup}–${warmup + measurement} s of ${duration} s · ${unmeasuredTail} s unmeasured tail`
                            : `Measurement window: ${warmup}–${warmup + measurement} s of ${duration} s`}
                      </span>
                    )}
                  </div>
                  <div className={styles.boundFields}>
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
                  </div>
                </div>

                <div className={styles.subGroup}>
                  <SloPolicyEditor value={slo} onChange={value => { setSlo(value); setDirty(true); setSaved(false); setReview(undefined); }}
                    latencyThreshold={values.p95LatencyMs ?? ''} errorRatio={values.maximumErrorRatio ?? ''}
                    onLatency={value => setValues(previous => ({ ...previous, p95LatencyMs: value }))}
                    onError={value => setValues(previous => ({ ...previous, maximumErrorRatio: value }))} />
                  {draft && !draft.sloPolicy && (
                    <Notice title="SLO review needed">Choose an explicit percentile and throughput condition before reviewing this draft.</Notice>
                  )}
                  {draft?.sloPolicy && draft.sloPolicy.resourceConditions == null && (
                    <Notice title="Resource SLO review needed">Choose target resource conditions or leave them unconfigured before reviewing.</Notice>
                  )}
                </div>

                <details className={styles.inlineDisclosure} open={Boolean(draft && !draft.executionBounds)}>
                  <summary>
                    Advanced budgets &amp; execution limits
                    {attemptCeiling !== undefined ? ` · ${attemptCeiling} s ceiling` : ''}
                  </summary>
                  <div className={styles.disclosureBody}>
                    {draft && !draft.executionBounds && (
                      <Notice title="Execution limits needed">Complete these limits and save a new revision before reviewing.</Notice>
                    )}
                    <div className={styles.boundFields}>
                      {advancedFieldKeys.map(([key, label, min, max, fieldStep]) => (
                        <TextField key={key} id={key} name={key} label={key === 'repetitions' && profile.mode === 'ADAPTIVE_LOAD' ? 'Matching results per load' : label} type="number" required min={min} max={max} step={fieldStep}
                          value={values[key] ?? ''} onChange={event => setValues(previous => ({ ...previous, [key]: event.target.value }))} />
                      ))}
                      {advancedExecutionFields.map(([key, label, min, max]) => (
                        key === 'workerCount' ? (
                          <div key={key} className={styles.readonlyField}>
                            <span className={styles.readonlyLabel}>Worker topology</span>
                            <strong className={styles.readonlyValue}>1 worker (single-worker mode)</strong>
                            <input type="hidden" name="workerCount" value={executionValues[key] || '1'} />
                          </div>
                        ) : (
                          <TextField key={key} id={key} name={key} label={label} type="number" required min={min} max={max} step={1}
                            value={executionValues[key] ?? ''} onChange={event => setExecutionValues(previous => ({ ...previous, [key]: event.target.value }))} />
                        )
                      ))}
                    </div>
                  </div>
                </details>
              </fieldset>
            </div>

            {reviewedPolicy && (
              <div className={summary.stack}>
                <h2 ref={stepHeading} tabIndex={-1} className={styles.srOnly}>Review &amp; save</h2>
                <div className={styles.reviewActionBar}>
                  <strong>Save &amp; validate draft</strong>
                  <div className={summary.actions}>
                    <Button type="submit" variant="secondary" disabled={busy || reviewBusy}>Validate settings</Button>
                    <Button type="submit" name="action" value="save" busy={busy} disabled={reviewBusy || !targetId}>Save draft</Button>
                  </div>
                </div>

                {!reviewPreviewOpen && (
                  <>
                    <SloSummary percentile={slo.latencyPercentile} latency={values.p95LatencyMs} errorRatio={values.maximumErrorRatio}
                      throughputKind={reviewedPolicy.throughputKind} throughput={slo.minimumThroughputRps}
                      throughputEmpty={slo.throughputChoice === 'NONE' ? 'Not configured' : slo.throughputChoice ? 'Not entered' : 'Not selected'}
                      resources={reviewedPolicy.resourceConditions} resourceEmpty={slo.resourceChoice === 'NONE' ? 'Not configured' : slo.resourceChoice ? 'Not entered' : 'Not selected'}
                      httpDefinition edit={<Button variant="secondary" disabled={busy || reviewBusy} onClick={() => goToStep(1)}>Edit load &amp; SLO</Button>} />

                    <LoadSummary profile={canPlot ? encodeProfile(profile, duration!) : null} duration={duration} warmup={warmup}
                      edit={<Button variant="secondary" disabled={busy || reviewBusy} onClick={() => goToStep(1)}>Edit load &amp; SLO</Button>} rows={[
                        ['Test mode', profile.mode === 'SINGLE_RUN' ? 'Single run' : profile.mode === 'ADAPTIVE_LOAD' ? 'Adaptive capacity' : 'Not selected'],
                        ['Load shape', profile.shape ? humanize(profile.shape) : 'Not selected'],
                        ['Starting rate', profile.mode === 'ADAPTIVE_LOAD' ? 'Selected per trial' : profile.startRate ? `${profile.startRate} iter/s` : 'Not entered'],
                        ['Load bounds', values.minimumRate && values.maximumRate ? `${values.minimumRate}–${values.maximumRate} iter/s` : 'Not entered'],
                        ['Duration / warm-up', duration !== undefined && warmup !== undefined ? `${duration} s total / ${warmup} s warm-up` : 'Not entered'],
                        ['Measurement window', measurement !== undefined && warmup !== undefined
                          ? `${warmup}–${warmup + measurement} s (${measurement} s)${unmeasuredTail > 0 ? ` · ${unmeasuredTail} s unmeasured tail` : ''}`
                          : 'Not entered'],
                      ]} />

                    <section className={summary.section} aria-label="Service and script">
                      <div className={summary.sectionHead}>
                        <div className={summary.sectionTitleRow}>
                          <Icon name="server" width={16} height={16} />
                          <h3>Service &amp; script</h3>
                        </div>
                        <Button variant="secondary" disabled={busy || reviewBusy} onClick={() => goToStep(0)}>Edit service &amp; script</Button>
                      </div>
                      <div className={summary.sectionBody}>
                        <SummaryRows rows={[
                          ['Service', targetName ?? (targetId ? 'Selected service' : 'Not selected')],
                          ['Script', scriptName ?? 'Not selected'],
                          ['Script approval', script ? script.approved ? 'Approved' : 'Needs approval' : 'Unavailable'],
                        ]} />
                        {(() => {
                          const scriptMax = script ? maxLiteralScriptTimeoutMs(script.source) : null;
                          const bound = Number(executionValues.requestTimeoutMs);
                          if (scriptMax !== null && Number.isFinite(bound) && bound > 0 && scriptMax > bound) {
                            return (
                              <Notice title="Script timeout exceeds experiment per-request bound" tone="error">
                                The selected script uses a literal timeout of {scriptMax} ms, which exceeds this experiment&apos;s per-request timeout bound ({bound} ms).
                                Either edit and approve a new script version with a timeout ≤ {bound} ms, or raise the experiment&apos;s per-request timeout bound under Execution limits before finalizing.
                              </Notice>
                            );
                          }
                          return null;
                        })()}
                      </div>
                    </section>

                    <details className={summary.more}>
                      <summary>Execution limits &amp; budgets</summary>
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

            {error && <Notice title="Validation unavailable" tone="error">{error}</Notice>}
            {saved && <Notice title="Draft saved">Ready to review and finalize below.</Notice>}
            {review && (review.valid
              ? <Notice title="Settings validated">Attempt ceiling {review.maximumAttemptSeconds} s · {review.reservedAttemptsPerLoad} reserved attempts per load.</Notice>
              : <Notice title="Review settings" tone="error">{review.errors.join(' ')}</Notice>)}
          </div>

          <div className={styles.stepActions}>
            {step > 0 ? (
              <Button variant="secondary" disabled={busy || reviewBusy} onClick={() => goToStep(step - 1)}>
                <Icon name="arrowLeft" width={14} height={14} />Back
              </Button>
            ) : <span />}
            <div className={styles.stepActionRight}>
              {draft && <a className={styles.inlineLink} href={`/experiments/new/?draft=${encodeURIComponent(draft.id)}`}>Reload saved draft</a>}
              {step < 2 && (
                <Button disabled={busy || reviewBusy} onClick={() => goToStep(step + 1)}>
                  Next: {stepNames[step + 1]} <Icon name="arrow" width={14} height={14} />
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

      {showAside && (
        <aside className={styles.builderAside} aria-label="Configuration blueprint">
          <section className={styles.blueprintCard}>
            <div className={styles.blueprintHead}>
              <div className={styles.blueprintTitle}>
                <Icon name="fileText" width={15} height={15} />
                <h3>Summary</h3>
              </div>
              <StatusBadge tone={readyCount === 2 ? 'success' : 'warning'}>{readyCount}/2 ready</StatusBadge>
            </div>
            <div className={styles.blueprintList}>
              <button type="button" className={styles.blueprintItem} onClick={() => goToStep(0)}>
                <span className={styles.blueprintKey}>Service</span>
                <span className={styles.blueprintVal}>{targetName ?? <span className={styles.unsetText}>Not selected</span>}</span>
              </button>
              <button type="button" className={styles.blueprintItem} onClick={() => goToStep(0)}>
                <span className={styles.blueprintKey}>Script</span>
                <span className={styles.blueprintVal}>
                  {scriptName ?? <span className={styles.unsetText}>Not selected</span>}
                  {script && <span className={styles.blueprintTag} data-approved={script.approved}>{script.approved ? 'Approved' : 'Needs approval'}</span>}
                </span>
              </button>
              <button type="button" className={styles.blueprintItem} onClick={() => goToStep(1)}>
                <span className={styles.blueprintKey}>Load profile</span>
                <span className={styles.blueprintVal}>
                  {profile.mode && profile.shape
                    ? `${profile.mode === 'ADAPTIVE_LOAD' ? 'Adaptive' : humanize(profile.shape)}${duration ? ` · ${duration} s` : ''}${profile.mode === 'SINGLE_RUN' && profile.startRate ? ` · ${profile.startRate} iter/s` : values.minimumRate && values.maximumRate ? ` · ${values.minimumRate}–${values.maximumRate} iter/s` : ''}`
                    : <span className={styles.unsetText}>Not configured</span>}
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
            </div>

            <div className={styles.blueprintActions}>
              <Button
                variant={readyCount === 2 ? 'primary' : 'secondary'}
                disabled={busy || reviewBusy || !targetId}
                onClick={() => goToStep(2)}
              >
                {readyCount === 2 ? 'Review & create snapshot' : 'Continue to review'}
              </Button>
              {!targetId && (
                <span className={styles.blueprintHint}>Select a service to continue.</span>
              )}
              {targetId && !scenarioId && (
                <span className={styles.blueprintHint}>Choose an approved script before creating a snapshot.</span>
              )}
            </div>
          </section>

          <Button
            variant="secondary"
            disabled={busy || reviewBusy}
            onClick={() => dock.openPageAction()}
          >
            <Icon name="sparkles" width={14} height={14} />Suggest settings with AI
          </Button>
        </aside>
      )}
    </div>
  </>;
}
