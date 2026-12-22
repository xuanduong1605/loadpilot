import { cleanUserMessage } from './user-errors';

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public retryAfterSeconds?: number,
  ) { super(message); }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, { ...init, credentials: 'same-origin', cache: 'no-store' });
  } catch (reason) {
    if (init.signal?.aborted) throw reason;
    throw new ApiError(0, 'UNAVAILABLE', 'Cannot reach the platform. Check your connection and try again.');
  }
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    const retryHeader = response.headers?.get('Retry-After');
    const parsedRetry = retryHeader && /^\d+$/.test(retryHeader.trim())
      ? Math.max(1, Math.min(60, Number.parseInt(retryHeader.trim(), 10)))
      : undefined;
    if (response.status === 401 && !path.endsWith('/login')) window.dispatchEvent(new Event('loadpilot:unauthenticated'));
    const fallbackMessage = response.status === 413
      ? 'The request is too large. Reduce the submitted data.'
      : 'The platform is unavailable. Try again later.';
    throw new ApiError(
      response.status,
      error.code ?? 'REQUEST_FAILED',
      cleanUserMessage(typeof error.message === 'string' ? error.message : '', fallbackMessage),
      parsedRetry,
    );
  }
  return response.status === 204 ? undefined as T : response.json();
}

export async function accessPost<T>(action: 'login' | 'logout', body?: URLSearchParams): Promise<T> {
  const csrf = await api<{ headerName: string; token: string }>('/api/access/csrf');
  return api<T>(`/api/access/${action}`, { method: 'POST', body, headers: { [csrf.headerName]: csrf.token } });
}

export async function mutate<T>(
  path: string,
  method: 'POST' | 'PUT' | 'DELETE',
  body?: unknown,
  options?: { signal?: AbortSignal },
): Promise<T> {
  const csrf = await api<{ headerName: string; token: string }>('/api/access/csrf', { signal: options?.signal });
  const headers: Record<string, string> = { [csrf.headerName]: csrf.token };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return api<T>(path, {
    method,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    headers,
    signal: options?.signal,
  });
}

export { returnPath } from './return-path';
