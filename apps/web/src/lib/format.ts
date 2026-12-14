export const UUID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function formatRelativeTime(iso?: string | null, fallback = '—'): string {
  if (!iso) return fallback;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return fallback;
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toDateString() === date.toDateString();
  const timePart = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (sameDay) return `Today, ${timePart}`;
  if (yesterday) return `Yesterday, ${timePart}`;
  return `${date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}, ${timePart}`;
}

export function humanize(value: string): string {
  const normalized = value.toLowerCase().replaceAll('_', ' ');
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

export function formatLoadUnit(unit?: string | null): string {
  if (!unit) return '';
  if (unit === 'HTTP_REQUESTS_PER_SECOND') return 'req/s';
  if (unit === 'ITERATIONS_PER_SECOND') return 'iter/s';
  if (unit === 'VIRTUAL_USERS') return 'VUs';
  return unit.toLowerCase().replaceAll('_', ' ');
}

const utcDateTimeFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  dateStyle: 'medium',
  timeStyle: 'medium',
});
const utcDateFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  day: 'numeric',
  month: 'short',
});
const utcTimeFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

export function formatUtcDateTime(iso?: string | null, fallback = '—'): string {
  if (!iso) return fallback;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return fallback;
  return `${utcDateTimeFmt.format(date)} UTC`;
}

export function formatUtcWindowRange(from: string, until: string): string {
  const start = new Date(from);
  const end = new Date(until);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return `${from} – ${until}`;
  const seconds = Math.max(0, Math.round((end.getTime() - start.getTime()) / 1000));
  const sameUtcDay = start.getUTCFullYear() === end.getUTCFullYear()
    && start.getUTCMonth() === end.getUTCMonth()
    && start.getUTCDate() === end.getUTCDate();
  if (sameUtcDay) {
    return `${utcDateFmt.format(start)}, ${utcTimeFmt.format(start)} – ${utcTimeFmt.format(end)} UTC (${seconds} s)`;
  }
  return `${utcDateFmt.format(start)} ${utcTimeFmt.format(start)} – ${utcDateFmt.format(end)} ${utcTimeFmt.format(end)} UTC (${seconds} s)`;
}
