import type { PrometheusAuthMode } from './connection-types';
import type { TargetInput } from './types';

export type ConnectionValues = { kubernetesUrl: string; kubernetesCa: string; kubernetesToken: string;
  prometheusUrl: string; prometheusCa: string; prometheusToken: string };
export const emptyConnection: ConnectionValues = { kubernetesUrl: '', kubernetesCa: '', kubernetesToken: '', prometheusUrl: '', prometheusCa: '', prometheusToken: '' };
export const CONNECTION_FILE_LIMIT = 32768;

export type BundleInputFile = { name: string; text: string };

export type ImportedConnectionBundle =
  | {
      kind: 'access-v1';
      namespace: string;
      connection: ConnectionValues;
      prometheusAuthMode: PrometheusAuthMode;
    }
  | {
      kind: 'legacy-v1';
      system: TargetInput;
      connection: ConnectionValues;
      prometheusAuthMode: PrometheusAuthMode;
    }
  | {
      kind: 'worker-inspection-v1';
      namespace: string;
      serviceAccount: string;
      serviceAccountUid: string;
      tokenExpiresAt: string;
      podMetricsStatus: 'available' | 'unavailable';
      prometheusStatus: 'available' | 'unavailable' | 'unconfigured';
      prometheusAuthMode: PrometheusAuthMode;
      connection: ConnectionValues;
    };

const DNS_LABEL = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const SAFE_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SERVICE_ACCOUNT_UID = /^[A-Za-z0-9._:-]{1,128}$/;
const BEARER_TOKEN = /^[A-Za-z0-9._~+/=\-]+$/;
const CERT_CHAIN = /^(?:-----BEGIN CERTIFICATE-----\s*[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----\s*)+$/;
const K8S_SERVICE_PROXY_PATH =
  /^\/api\/v1\/namespaces\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\/services\/(?:(?:http|https):)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?::[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)?\/proxy\/?$/;
const WORKER_BUNDLE_KEYS = new Set([
  'schemaVersion',
  'namespace',
  'serviceAccount',
  'serviceAccountUid',
  'kubernetesUrl',
  'kubernetesCaFile',
  'kubernetesTokenFile',
  'tokenExpiresAt',
  'renewalMode',
  'podMetricsStatus',
  'prometheusUrl',
  'prometheusCredentialMode',
  'prometheusStatus',
]);

function parseUrl(value: string, tls: boolean, invalid: () => Error): URL {
  try {
    const parsed = new URL(value);
    if (!(tls ? parsed.protocol === 'https:' : ['http:', 'https:'].includes(parsed.protocol))
      || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.port === '0') {
      throw invalid();
    }
    return parsed;
  } catch {
    throw invalid();
  }
}

function validateCaPem(ca: string): string {
  const stripped = ca.trim();
  if (!stripped) return '';
  if (stripped.length > 16384 || /PRIVATE KEY/i.test(stripped) || !CERT_CHAIN.test(stripped)) {
    throw new Error('Certificate authority fields must contain only PEM X.509 certificates, never private keys.');
  }
  return stripped;
}

function fileBasename(name: string): string {
  return name.split(/[\\/]/).pop() ?? name;
}

/** Accept our data-only file, never kubeconfig, executable configuration or unknown fields. */
export function readConnectionFile(text: string): { system: TargetInput; connection: ConnectionValues } {
  const invalid = () => new Error('Choose a Loadpilot connection file created by the setup helper. Kubernetes kubeconfigs are not supported.');
  if (new TextEncoder().encode(text).length > CONNECTION_FILE_LIMIT) throw invalid();
  let data: unknown;
  try { data = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw invalid(); }
  const object = (value: unknown): Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
    return value as Record<string, unknown>;
  };
  const root = object(data);
  if (root.format !== 'loadpilot-connection-v1' || Object.keys(root).some(k => !['format', 'system', 'connection'].includes(k))) throw invalid();
  const system = object(root.system), connection = object(root.connection);
  const lengths: Record<string, number> = { name: 100, baseUrl: 2048, environment: 11, namespace: 63, deployment: 253, container: 63 };
  if (Object.keys(system).some(k => !Object.hasOwn(lengths, k)) || Object.entries(lengths).some(([key, max]) => typeof system[key] !== 'string' || !(system[key] as string).trim() || (system[key] as string).length > max)) throw invalid();
  if (!['DEVELOPMENT', 'STAGING', 'PRODUCTION'].includes(system.environment as string)) throw invalid();
  const copied = { ...emptyConnection };
  for (const key of Object.keys(connection)) {
    if (!Object.hasOwn(copied, key)) throw invalid();
    const field = key as keyof ConnectionValues, value = connection[key];
    const max = key.endsWith('Ca') ? 16384 : key.endsWith('Token') ? 8192 : 2048;
    if (typeof value !== 'string' || value.length > max) throw invalid();
    copied[field] = value;
  }
  if (!copied.kubernetesUrl || !copied.kubernetesToken) throw invalid();
  parseUrl(system.baseUrl as string, false, invalid);
  if (parseUrl(copied.kubernetesUrl, true, invalid).pathname !== '/') throw invalid();
  if (copied.prometheusUrl) parseUrl(copied.prometheusUrl, true, invalid);
  if (!DNS_LABEL.test(system.namespace as string) || !DNS_LABEL.test(system.container as string)
    || (system.deployment as string).split('.').some(part => part.length > 63 || !DNS_LABEL.test(part))) throw invalid();
  if (![copied.kubernetesToken, copied.prometheusToken].every(value => /^[A-Za-z0-9._~+/=\-]*$/.test(value))) throw invalid();
  validateCaPem(copied.kubernetesCa);
  validateCaPem(copied.prometheusCa);
  return { system: { ...system, credentialRef: '', monitoringRef: '' } as TargetInput, connection: copied };
}

/**
 * Accepts the 3-file registration bundle produced by loadpilot-worker's scripts/bootstrap-inspection.py:
 * connection.json (schemaVersion: 1), inspection-ca.pem, and inspection-token.
 */
export function readWorkerInspectionBundle(files: BundleInputFile[]): Extract<ImportedConnectionBundle, { kind: 'worker-inspection-v1' }> {
  const invalid = () => new Error(
    'Choose a valid inspection bundle from scripts/bootstrap-inspection.py (connection.json, inspection-ca.pem, and inspection-token). Kubernetes kubeconfigs are not supported.',
  );
  if (!files.length || files.length > 6) throw invalid();

  const byName = new Map<string, string>();
  for (const file of files) {
    if (new TextEncoder().encode(file.text).length > CONNECTION_FILE_LIMIT) {
      throw new Error(`Bundle file "${fileBasename(file.name)}" exceeds the 32 KiB limit.`);
    }
    byName.set(fileBasename(file.name), file.text);
  }

  const metaEntry = byName.get('connection.json')
    ?? files.find(f => fileBasename(f.name).toLowerCase().endsWith('.json'))?.text;
  if (!metaEntry) throw invalid();

  let parsed: unknown;
  try { parsed = JSON.parse(metaEntry.replace(/^\uFEFF/, '')); } catch { throw invalid(); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid();
  const root = parsed as Record<string, unknown>;
  if (root.schemaVersion !== 1 || Object.keys(root).some(key => !WORKER_BUNDLE_KEYS.has(key))) throw invalid();

  const str = (key: string, max: number): string => {
    const val = root[key];
    if (typeof val !== 'string' || !val.trim() || val.length > max) throw invalid();
    return val.trim();
  };

  const namespace = str('namespace', 63);
  const serviceAccount = str('serviceAccount', 63);
  const serviceAccountUid = str('serviceAccountUid', 128);
  const kubernetesUrl = str('kubernetesUrl', 2048).replace(/\/+$/, '');
  const kubernetesCaFile = str('kubernetesCaFile', 128);
  const kubernetesTokenFile = str('kubernetesTokenFile', 128);
  const tokenExpiresAt = str('tokenExpiresAt', 64);
  const renewalMode = str('renewalMode', 64);
  const podMetricsStatus = str('podMetricsStatus', 32);
  const prometheusStatus = str('prometheusStatus', 32);

  if (!DNS_LABEL.test(namespace) || !DNS_LABEL.test(serviceAccount) || !SERVICE_ACCOUNT_UID.test(serviceAccountUid)) {
    throw invalid();
  }
  if (renewalMode !== 'SERVICE_ACCOUNT_TOKEN_REQUEST') throw invalid();
  if (podMetricsStatus !== 'available' && podMetricsStatus !== 'unavailable') throw invalid();
  if (prometheusStatus !== 'available' && prometheusStatus !== 'unavailable' && prometheusStatus !== 'unconfigured') throw invalid();
  if (Number.isNaN(Date.parse(tokenExpiresAt))) throw invalid();

  if (!SAFE_FILENAME.test(kubernetesCaFile) || !SAFE_FILENAME.test(kubernetesTokenFile)
    || kubernetesCaFile === '.' || kubernetesCaFile === '..'
    || kubernetesTokenFile === '.' || kubernetesTokenFile === '..'
    || kubernetesCaFile === kubernetesTokenFile) {
    throw invalid();
  }

  const kubeOrigin = parseUrl(kubernetesUrl, true, invalid);
  if (kubeOrigin.pathname !== '/') throw invalid();

  const rawPromUrl = root.prometheusUrl;
  const rawPromMode = root.prometheusCredentialMode;
  let prometheusUrl = '';
  let prometheusAuthMode: PrometheusAuthMode = 'INDEPENDENT';

  if (rawPromMode === null || rawPromMode === undefined) {
    if (rawPromUrl !== null && rawPromUrl !== undefined && rawPromUrl !== '') throw invalid();
  } else if (rawPromMode === 'SHARED_KUBERNETES') {
    if (typeof rawPromUrl !== 'string' || !rawPromUrl.trim() || rawPromUrl.length > 2048) throw invalid();
    const parsedProm = parseUrl(rawPromUrl.trim(), true, invalid);
    if (parsedProm.origin !== kubeOrigin.origin || !K8S_SERVICE_PROXY_PATH.test(parsedProm.pathname)) {
      throw new Error('Shared Kubernetes Prometheus proxy URL in connection.json must match the Kubernetes API origin and /api/v1/namespaces/<ns>/services/<svc>/proxy path.');
    }
    prometheusUrl = rawPromUrl.trim().replace(/\/+$/, '');
    prometheusAuthMode = 'SHARED_KUBERNETES';
  } else {
    throw invalid();
  }

  const rawCa = byName.get(kubernetesCaFile);
  const rawToken = byName.get(kubernetesTokenFile);
  if (rawCa === undefined || rawToken === undefined) {
    throw new Error(
      `Select connection.json together with ${kubernetesCaFile} and ${kubernetesTokenFile} from the bootstrap output directory.`,
    );
  }

  const kubernetesCa = validateCaPem(rawCa);
  if (!kubernetesCa) {
    throw new Error(`Certificate file "${kubernetesCaFile}" is empty or invalid.`);
  }
  const kubernetesToken = rawToken.trim();
  if (!kubernetesToken || kubernetesToken.length > 8192 || !BEARER_TOKEN.test(kubernetesToken)) {
    throw new Error(`Token file "${kubernetesTokenFile}" does not contain a valid bearer token.`);
  }

  return {
    kind: 'worker-inspection-v1',
    namespace,
    serviceAccount,
    serviceAccountUid,
    tokenExpiresAt,
    podMetricsStatus,
    prometheusStatus,
    prometheusAuthMode,
    connection: {
      kubernetesUrl,
      kubernetesCa,
      kubernetesToken,
      prometheusUrl,
      prometheusCa: '',
      prometheusToken: '',
    },
  };
}

const ACCESS_FILE_KEYS = ['format', 'namespace', 'kubernetesUrl', 'kubernetesToken', 'kubernetesCaData'];

/** The file written by the setup command shown under Connect cluster. */
function readAccessFile(root: Record<string, unknown>): Extract<ImportedConnectionBundle, { kind: 'access-v1' }> {
  const invalid = () => new Error('This connection file is incomplete. Run the setup command again, then choose the new file.');
  if (Object.keys(root).length !== ACCESS_FILE_KEYS.length
    || ACCESS_FILE_KEYS.some(key => typeof root[key] !== 'string')) throw invalid();
  const file = root as Record<string, string>;
  const kubernetesToken = file.kubernetesToken.trim();
  if (!DNS_LABEL.test(file.namespace) || kubernetesToken.length > 8192 || !BEARER_TOKEN.test(kubernetesToken)) throw invalid();
  if (file.kubernetesUrl.length > 2048 || parseUrl(file.kubernetesUrl, true, invalid).pathname !== '/') throw invalid();
  let ca: string;
  try { ca = atob(file.kubernetesCaData.trim()); } catch { throw invalid(); }
  return {
    kind: 'access-v1',
    namespace: file.namespace,
    prometheusAuthMode: 'INDEPENDENT',
    connection: { ...emptyConnection, kubernetesUrl: file.kubernetesUrl, kubernetesToken, kubernetesCa: validateCaPem(ca) },
  };
}

/** Auto-detects the setup command's file, a bootstrap-inspection.py multi-file bundle or a legacy single-file loadpilot-connection-v1 JSON. */
export function importConnectionBundleFiles(files: BundleInputFile[]): ImportedConnectionBundle {
  if (!files.length) {
    throw new Error('Select a Loadpilot connection file or bootstrap inspection bundle.');
  }
  const jsonFile = files.find(f => fileBasename(f.name) === 'connection.json')
    ?? files.find(f => fileBasename(f.name).toLowerCase().endsWith('.json'))
    ?? files[0];

  let peek: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(jsonFile.text.replace(/^\uFEFF/, ''));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      peek = parsed as Record<string, unknown>;
    }
  } catch {
    peek = null;
  }

  if (peek?.format === 'loadpilot-access-v1') {
    if (new TextEncoder().encode(jsonFile.text).length > CONNECTION_FILE_LIMIT) throw new Error('Connection files must be 32 KiB or smaller.');
    return readAccessFile(peek);
  }
  if (peek && peek.schemaVersion === 1) {
    return readWorkerInspectionBundle(files);
  }
  if (files.length === 1) {
    const legacy = readConnectionFile(files[0].text);
    return {
      kind: 'legacy-v1',
      system: legacy.system,
      connection: legacy.connection,
      prometheusAuthMode: 'INDEPENDENT',
    };
  }
  return readWorkerInspectionBundle(files);
}
