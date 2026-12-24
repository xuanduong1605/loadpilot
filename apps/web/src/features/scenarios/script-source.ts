export type ScriptRequest = { method: 'GET' | 'HEAD'; path: string; expectedStatus: number | null };

export const MAX_REQUESTS = 4;

/** Paths mentioned in a description. Must match GOAL_PATH_TOKEN in AssistantScriptDraft.java. */
export function mentionedPaths(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/(?<=^|[\s"'`([,;:=>])(\/[^\s"'`)\],;]*)/g)) {
    let token = match[1];
    while (token.length > 1 && /[.,;!?:]$/.test(token)) token = token.slice(0, -1);
    if (!found.includes(token)) found.push(token);
  }
  return found;
}

export function isValidPath(path: string): boolean {
  return path.length <= 512 && /^\/(?!\/)[^?#\\\s]*$/.test(path) && !path.split('/').some(part => part === '.' || part === '..');
}

export function requestUrl(baseUrl: string, path: string): string {
  return new URL(path, baseUrl).href;
}

/** Same shape as the server's draft, so the result passes the execution policy: literal URL, timeout and no redirects. */
export function renderScript(baseUrl: string, requests: ScriptRequest[], timeoutMs: number): string {
  const lines = ["import http from 'k6/http';", "import { check } from 'k6';", '', 'export default function () {'];
  requests.forEach((request, index) => {
    const single = requests.length === 1;
    const name = single ? 'response' : `response${index + 1}`;
    const label = single ? 'expected HTTP status' : `request ${index + 1} expected HTTP status`;
    const condition = request.expectedStatus === null ? 'r.status >= 200 && r.status < 400' : `r.status === ${request.expectedStatus}`;
    lines.push(`  const ${name} = http.${request.method.toLowerCase()}(${JSON.stringify(requestUrl(baseUrl, request.path))}, { timeout: ${timeoutMs}, redirects: 0, tags: { name: ${JSON.stringify(`${request.method} ${new URL(requestUrl(baseUrl, request.path)).pathname}`)} } });`);
    lines.push(`  check(${name}, { '${label}': (r) => ${condition} });`);
  });
  return `${[...lines, '}'].join('\n')}\n`;
}

/** Starting point for requests whose path changes. The values must stay in the script, so they can be reviewed. */
export function renderVaryingScript(baseUrl: string, timeoutMs: number): string {
  return `import http from 'k6/http';
import { check } from 'k6';

// Replace these with real IDs from the service.
const productIds = ['1', '2', '3'];

export default function () {
  const id = productIds[Math.floor(Math.random() * productIds.length)];
  const response = http.get(\`${requestUrl(baseUrl, '/products/')}\${id}\`, { timeout: ${timeoutMs}, redirects: 0, tags: { name: 'GET /products/{id}' } });
  check(response, { 'expected HTTP status': (r) => r.status === 200 });
}
`;
}

/** Starting point for a script that logs in. The worker reads the account from a Kubernetes Secret, so the script never contains it. */
export function renderLoginScript(baseUrl: string, timeoutMs: number): string {
  const request = `timeout: ${timeoutMs}, redirects: 0`;
  return `import http from 'k6/http';
import { check } from 'k6';
import { account } from './account.js';

export default function () {
  // Change the paths and field names to match the service.
  const login = http.post('${requestUrl(baseUrl, '/login')}', JSON.stringify({ username: account.username, password: account.password }),
    { ${request}, responseType: 'text', headers: { 'Content-Type': 'application/json' }, tags: { name: 'POST /login' } });
  if (!check(login, { 'logged in': (r) => r.status === 200 })) return;
  const token = login.json('token');

  const response = http.get('${requestUrl(baseUrl, '/orders')}', { ${request}, headers: { Authorization: \`Bearer \${token}\` }, tags: { name: 'GET /orders' } });
  check(response, { 'expected HTTP status': (r) => r.status === 200 });
}
`;
}

/** Must match K6TestAccount.usedBy and K6TestAccount.secretName on the server. */
export function usesTestAccount(source: string): boolean {
  return source.includes('./account.js');
}

export function testAccountCommand(targetId: string, namespace: string): string {
  return `kubectl -n ${namespace} create secret generic loadpilot-account-${targetId} --from-env-file=account.env`;
}

/** Origins of literal HTTP URLs in the source. */
export function scriptOrigins(source: string): string[] {
  const origins = new Set<string>();
  for (const match of source.matchAll(/["'`](https?:\/\/[^"'`\s\\]+)/g)) {
    try { origins.add(new URL(match[1]).origin); } catch { /* Not a complete URL yet */ }
  }
  return [...origins];
}

export function originOf(url: string): string | null {
  try { return new URL(url).origin; } catch { return null; }
}

export type DiffLine = { kind: 'same' | 'add' | 'remove'; text: string };

/** Line diff. Drafts are a few lines, so the table stays small even for a 64 KiB original. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.replace(/\n$/, '').split('\n');
  const b = after.replace(/\n$/, '').split('\n');
  const common = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i][j] = a[i] === b[j] ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1]);
    }
  }
  const result: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { result.push({ kind: 'same', text: a[i] }); i++; j++; }
    else if (j >= b.length || (i < a.length && common[i + 1][j] >= common[i][j + 1])) result.push({ kind: 'remove', text: a[i++] });
    else result.push({ kind: 'add', text: b[j++] });
  }
  return result;
}
