export type FormattedLabel = {
  label: string;
  detail?: string;
};

export type FormattedSource = {
  primary: string;
  detail?: string;
};

const ENUM_LABELS: Record<string, string> = {
  HTTP_200_399_WITHOUT_TRANSPORT_ERROR: 'A request succeeds with HTTP 200 to 399',
  MAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW: 'Peak of all pods',
};

function humanizeEnum(token: string): string {
  if (ENUM_LABELS[token]) return ENUM_LABELS[token];
  const words = token.toLowerCase().replaceAll('_', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Removes raw backend enum constants (e.g. HTTP_200_399_WITHOUT_TRANSPORT_ERROR)
 * from condition labels while preserving the underlying definition as secondary detail.
 */
export function formatConditionLabel(rawLabel: string): FormattedLabel {
  const trimmed = rawLabel.trim();
  const enumParen = trimmed.match(/^(.*?)\s*\(([A-Z][A-Z0-9_]{4,})\)\s*$/);
  if (enumParen) {
    return {
      label: enumParen[1].trim(),
      detail: humanizeEnum(enumParen[2]),
    };
  }
  const cleaned = trimmed.replace(/\b[A-Z][A-Z0-9]{2,}_[A-Z0-9_]{3,}\b/g, humanizeEnum);
  return { label: cleaned };
}

/**
 * Formats verbose backend evidence source strings into scannable primary + secondary labels,
 * stripping internal aggregation enums and Deployment UUIDs from the primary table view.
 */
export function formatConditionSource(rawSource: string): FormattedSource {
  const trimmed = rawSource.trim();
  if (!trimmed) return { primary: 'Unavailable' };

  const podMetrics = trimmed.match(/^Kubernetes PodMetrics\s*\((.+)\)$/i);
  if (podMetrics) {
    const inside = podMetrics[1];
    const samplesMatch = inside.match(/(\d+)\s+valid\s+samples\s+across\s+([^\s,;)]+)/i);
    const podsMatch = inside.match(/\bpods\s*=\s*(\d+)/i);
    const parts: string[] = [];
    if (podsMatch) {
      const count = Number(podsMatch[1]);
      parts.push(`Peak across ${count} ${count === 1 ? 'pod' : 'pods'}`);
    } else if (/MAXIMUM_OF_POD_SUM/i.test(inside)) {
      parts.push('Peak of all pods');
    }
    if (samplesMatch) {
      parts.push(`${samplesMatch[1]} samples (${samplesMatch[2]})`);
    }
    return {
      primary: 'Kubernetes metrics',
      detail: parts.length > 0 ? parts.join(', ') : undefined,
    };
  }

  const k6PostWarmup = trimmed.match(/^k6 JSON\s*\/\s*completed Pod log\s*\(([^)]+)\)$/i);
  if (k6PostWarmup) {
    const scope = k6PostWarmup[1].trim();
    return {
      primary: 'k6 log',
      detail: scope.charAt(0).toUpperCase() + scope.slice(1),
    };
  }

  const k6Summary = trimmed.match(/^k6 summary\s*\(([^)]+)\)$/i);
  if (k6Summary) return { primary: 'k6 summary', detail: k6Summary[1].charAt(0).toUpperCase() + k6Summary[1].slice(1) };

  // Generic sanitizer: strip Deployment/workload UUIDs and humanize screaming-snake tokens
  const stripped = trimmed
    .replace(/,?\s*\buid\s*=\s*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
    .replace(/\b[A-Z][A-Z0-9]{2,}_[A-Z0-9_]{3,}\b/g, humanizeEnum)
    .replace(/\(\s*;\s*/g, '(')
    .replace(/;\s*\)/g, ')')
    .replace(/,\s*\)/g, ')')
    .replace(/\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  const parenSplit = stripped.match(/^(.*?)\s*\(([^)]+)\)$/);
  if (parenSplit) {
    return {
      primary: parenSplit[1].trim(),
      detail: parenSplit[2].trim(),
    };
  }
  return { primary: stripped };
}

/**
 * Normalizes over-precise 3–4 decimal backend floats in summary prose
 * (e.g. "53.7408 ms > threshold 1.0000 ms") so they match formatted table values.
 */
export function formatVerdictSummary(summary: string): string {
  return summary.replace(/\b(\d+\.\d{3,})\b/g, match => {
    const n = Number(match);
    if (!Number.isFinite(n)) return match;
    return n.toLocaleString('en', { maximumFractionDigits: 2 });
  });
}

export type GeneratorHealth = {
  state: 'HEALTHY' | 'NEAR_LIMIT' | 'OVERLOADED' | 'UNKNOWN';
  maxCpuMillicores: number | null;
  cpuLimitMillicores: number | null;
  maxMemoryMiB: number | null;
  memoryLimitMiB: number | null;
  readings: number;
  peakAllocatedVUs: number | null;
  maximumVUs: number | null;
  vuLimitReached: boolean | null;
  reason: string | null;
};

const GENERATOR_LABELS: Record<GeneratorHealth['state'], string> = {
  HEALTHY: 'Healthy',
  NEAR_LIMIT: 'Near its limit',
  OVERLOADED: 'Overloaded',
  UNKNOWN: 'Unknown',
};

/** One line on the load generator. Results saved before this was measured have no health record. */
export function formatGeneratorHealth(health: GeneratorHealth | null | undefined): { label: string; detail?: string } {
  if (!health) return { label: 'Not measured' };
  const share = (used: number | null, limit: number | null) =>
    used != null && limit ? `${Math.round((used / limit) * 100)}%` : null;
  const cpu = share(health.maxCpuMillicores, health.cpuLimitMillicores);
  const memory = share(health.maxMemoryMiB, health.memoryLimitMiB);
  const parts = health.state !== 'UNKNOWN' && cpu && memory
    ? [`Peak CPU ${cpu}, memory ${memory} of its limits.`]
    : health.reason ? [health.reason] : [];
  if (health.vuLimitReached) parts.push(`All ${health.maximumVUs} virtual users were in use and work was dropped.`);
  return { label: GENERATOR_LABELS[health.state] ?? 'Unknown', detail: parts.join(' ') || undefined };
}
