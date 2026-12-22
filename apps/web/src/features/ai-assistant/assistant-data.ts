type Task = 'ASK' | 'SCRIPT' | 'STATUS' | 'START' | 'RESULT' | 'EDIT' | 'REPORT';

export const starterPrompts: string[] = [
  'How do I approve a script?',
  'Show me an example k6 response check.',
  'What do my latest run results show?',
];

export type Capabilities = {
  enabled?: boolean;
  providerAvailable?: boolean;
  providerName?: string;
  storedInPlatform?: boolean;
  analysisFields?: string[];
  model?: string;
  provider?: string;
};

export function formatRelativeAge(iso: string): string {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 60_000) return 'now';
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d`;
  return `${Math.floor(days / 30)}mo`;
}

const linkedPrompts: Partial<Record<Task, string>> = {
  SCRIPT: 'Help me revise a k6 scenario.',
  STATUS: 'What is the status of my latest run?',
  START: 'How do I start a test run?',
  RESULT: 'What do my latest run results show?',
  EDIT: 'Help me update my experiment settings.',
};
export type Summary = { id: string; title: string; turnCount: number; updatedAt: string };
type Destination = 'SYSTEMS' | 'SCRIPTS' | 'SCRIPT_EDITOR' | 'RUNS' | 'RUN_MONITOR' | 'RUN_EVIDENCE' | 'INPUTS' | 'INPUT_REVIEW' | 'SETUP';
type AnswerLink = { destination: Destination; recordId: string | null; version: number | null; label: string };
export type Message = { text: string; task: Task; recordId: string | null; requestId: string; expectedTurns: number };
export type EvidenceId = 'WHOLE_RUN' | 'PARTIAL_HTTP' | 'COMPARISON_WHOLE_RUN' | 'MEASUREMENT_WINDOW' | 'COMPARISON_MEASUREMENT_WINDOW';
export type SuggestedRunChange = 'CAPTURE_POST_WARMUP_WINDOW' | 'CHECK_MEASUREMENT_CAPTURE' | 'ISOLATE_FAILING_REQUEST' | 'REPEAT_MATCHED_RUN';
export type ProviderIssue = 'BUSY' | 'TIMEOUT' | 'TOKEN_LIMIT' | 'REQUEST_REJECTED' | 'INVALID_RESPONSE' | 'UNAVAILABLE';
export type ResponseSource = 'BUILT_IN_ONLY' | 'GEMINI' | 'FALLBACK_AFTER_PROVIDER_ISSUE';

export function providerIssueMessage(issue?: ProviderIssue, includeFallbackHint = true) {
  const fallback = includeFallbackHint ? ' Built-in guidance remains available.' : '';
  switch (issue) {
    case 'BUSY': return 'The AI assistant is handling too many requests. Wait a moment and retry.';
    case 'TIMEOUT': return `The AI assistant took too long to reply.${fallback}`;
    case 'TOKEN_LIMIT': return 'The AI assistant reached its response limit before finishing. Retry or ask a narrower question.';
    case 'REQUEST_REJECTED': return `The AI assistant could not process this request.${fallback}`;
    case 'INVALID_RESPONSE': return `The AI assistant returned an unusable response.${fallback}`;
    default: return `The AI assistant is temporarily unavailable.${fallback}`;
  }
}

export function providerIssueBadge(issue?: ProviderIssue): { tone: 'warning' | 'danger'; label: string } {
  switch (issue) {
    case 'TIMEOUT': return { tone: 'warning', label: 'AI timed out' };
    case 'TOKEN_LIMIT': return { tone: 'warning', label: 'Response limit reached' };
    case 'BUSY': return { tone: 'warning', label: 'AI busy' };
    case 'REQUEST_REJECTED': return { tone: 'warning', label: 'Request rejected' };
    case 'INVALID_RESPONSE': return { tone: 'warning', label: 'Response unusable' };
    default: return { tone: 'warning', label: 'AI unavailable' };
  }
}

export function replyOutcomeBadge(reply: Turn['reply']): { tone: 'neutral' | 'success' | 'warning' | 'danger'; label: string } {
  if (reply.analysis) {
    if (reply.analysis.status === 'READY') return { tone: 'success', label: 'AI findings' };
    if (reply.analysis.status === 'PROVIDER_UNAVAILABLE') {
      return providerIssueBadge(reply.analysis.providerIssue ?? reply.providerIssue);
    }
    return { tone: 'neutral', label: 'Built-in evidence only' };
  }
  if (reply.providerUnavailable || reply.responseSource === 'FALLBACK_AFTER_PROVIDER_ISSUE') {
    return providerIssueBadge(reply.providerIssue);
  }
  if (reply.responseSource === 'GEMINI' || Boolean(reply.suggestion)) {
    return { tone: 'success', label: 'AI Assistant' };
  }
  return { tone: 'neutral', label: 'Built-in guidance' };
}

export type RunAnalysis = {
  status: 'READY' | 'INSUFFICIENT_DATA' | 'PROVIDER_UNAVAILABLE';
  runStatus: string;
  verdict: string;
  providerIssue?: ProviderIssue;
  sloContext?: {
    latencyPercentile: string;
    latencyThresholdMs: number;
    maximumErrorRatio: number;
    plannedWarmupSeconds: number;
    plannedMeasurementSeconds: number;
    measurementWindowCaptured: boolean;
    verdictValid?: boolean;
    coverageGapReason: string;
    evidenceGapKind?: 'CAPTURED' | 'CAPTURE_OR_PERSISTENCE_FAILED' | 'NOT_CONFIGURED';
    resourceConditions?: {
      metric: string;
      label: string;
      actualValue?: number | null;
      thresholdValue?: number | null;
      operator?: string | null;
      unit?: string | null;
      status?: string | null;
      source?: string | null;
      reason?: string | null;
    }[];
  };
  comparison?: {
    runId: string;
    runStatus: string;
    verdict: string;
    requestedIterationsPerSecond: number;
    sloContext?: RunAnalysis['sloContext'];
    baselineAchievedIterationsPerSecond?: number | null;
    candidateAchievedIterationsPerSecond?: number | null;
    achievedLoadVerified?: boolean | null;
  };
  observations: {
    id: EvidenceId;
    from: string;
    until: string;
    httpRequests: number;
    p90LatencyMs?: number | null;
    p95LatencyMs: number;
    p99LatencyMs?: number | null;
    httpFailureRatio: number;
    httpRequestsPerSecond: number | null;
    podSpanSeconds?: number | null;
    k6DurationSeconds?: number | null;
    rateDenominator?: string | null;
    achievedIterationsPerSecond?: number | null;
    achievedLoadVerified?: boolean | null;
    cpuUsageMillicores?: number | null;
    memoryWorkingSetMiB?: number | null;
    resourceSource?: string | null;
    resourceAvailable?: boolean | null;
    resourceFresh?: boolean | null;
  }[];
  findings: { hypothesis: string; suggestedCheck: string; evidenceIds: EvidenceId[]; suggestedChange?: SuggestedRunChange }[];
};
export type Turn = Omit<Message, 'expectedTurns'> & {
  number: number;
  reply: { text: string; links: AnswerLink[]; suggestion: string | null; providerUnavailable: boolean; analysis?: RunAnalysis; providerIssue?: ProviderIssue; responseSource?: ResponseSource };
};
export type Conversation = { summary: Summary; turns: Turn[] };
export type History = { items: Summary[]; hasMore: boolean };
export type Sent = { summary: Summary; turn: Turn };

import { UUID_PATTERN } from '../../lib/format';

export const uuid = UUID_PATTERN;
export const promptFromQuery = (value: string | null): string => value && Object.hasOwn(linkedPrompts, value)
  ? linkedPrompts[value as Task] ?? '' : '';

const SYNTHETIC_ANALYSIS_PROMPTS = new Set([
  'Analyze saved run evidence with AI assistant.',
  'Compare saved run evidence with AI assistant.',
]);

export function isSyntheticAnalysisPrompt(text: string): boolean {
  return SYNTHETIC_ANALYSIS_PROMPTS.has(text.trim());
}

export function humanizeEvidenceText(text: string): string {
  return text
    .replace(/\bCPU_USAGE_MILLICORES\b/g, 'Target CPU')
    .replace(/\bMEMORY_WORKING_SET_MIB\b/g, 'Target memory')
    .replace(/\bHTTP_200_399_WITHOUT_TRANSPORT_ERROR\b/g, 'HTTP 200–399 without transport error')
    .replace(/\bINSUFFICIENT_DATA\b/g, 'Insufficient data')
    .replace(/\bUNEVALUATED\b/g, 'Unevaluated')
    .replace(/\bMAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW\b/g, 'peak across deployment pods');
}

export function answerHref(link: AnswerLink): string | undefined {
  const id = link.recordId && uuid.test(link.recordId) ? link.recordId : null;
  switch (link.destination) {
    case 'SYSTEMS': return '/targets/';
    case 'SCRIPTS': return '/scenarios/';
    case 'SCRIPT_EDITOR': return id ? `/scenarios/editor/?id=${id}` : '/scenarios/editor/';
    case 'RUNS': return '/experiments/';
    case 'RUN_MONITOR': return id ? `/experiments/monitor/?run=${id}` : undefined;
    case 'RUN_EVIDENCE': return id ? `/experiments/monitor/?run=${id}&panel=evidence` : undefined;
    case 'INPUTS': return '/experiments/review/';
    case 'INPUT_REVIEW': return id ? `/experiments/review/?snapshot=${id}` : undefined;
    case 'SETUP': return id ? `/experiments/new/?draft=${id}` : '/experiments/new/';
  }
}
