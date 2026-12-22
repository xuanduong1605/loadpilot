import type { EndpointValidation } from '../targets/registration-validation';

/** How the Loadpilot server will reach a cluster address the user read from kubectl. */
export type ClusterAddress =
  | { kind: 'empty' }
  | { kind: 'invalid'; error: string }
  | {
      kind: 'ready';
      /** The address to connect with. For a cluster on this computer it is the server's end of the tunnel. */
      origin: string;
      /** Null until the server's approved list is known. */
      approved: boolean | null;
      /** The SSH command that makes a cluster on this computer reachable, or null when none is needed. */
      tunnel: string | null;
    };

const TUNNEL_PORT = '16443';
const LOCAL_NAMES = new Set(['localhost', '0.0.0.0', '[::1]', '[::]', 'host.docker.internal', 'kubernetes.docker.internal']);
/** Origins end up inside generated shell commands, so only plain hosts and ports pass. */
const PLAIN_ORIGIN = /^https:\/\/(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::\d{1,5})?$/;

/** True when an address only means something on the computer it was read from. */
export function isLocalAddress(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return LOCAL_NAMES.has(hostname) || /^127\./.test(hostname);
  } catch {
    return false;
  }
}

export function clusterAddress(check: EndpointValidation, allowedOrigins?: string[]): ClusterAddress {
  if (check.empty) return { kind: 'empty' };
  if (!check.valid || !check.origin) return { kind: 'invalid', error: check.error ?? 'Enter the cluster address, starting with https://.' };
  if (!PLAIN_ORIGIN.test(check.origin)) return { kind: 'invalid', error: 'Enter a plain address such as https://cluster.example.com:6443.' };

  const approvedFor = (origin: string) => (allowedOrigins ? allowedOrigins.includes(origin) : null);
  if (!isLocalAddress(check.origin)) return { kind: 'ready', origin: check.origin, approved: approvedFor(check.origin), tunnel: null };

  const localPort = new URL(check.origin).port || '443';
  const candidates = [`https://127.0.0.1:${localPort}`, ...(allowedOrigins ?? []).filter(origin => /^https:\/\/127\.0\.0\.1:\d+$/.test(origin))];
  const origin = candidates.find(item => allowedOrigins?.includes(item)) ?? `https://127.0.0.1:${TUNNEL_PORT}`;
  const serverPort = new URL(origin).port || '443';
  return {
    kind: 'ready',
    origin,
    approved: approvedFor(origin),
    tunnel: `ssh -N -o ExitOnForwardFailure=yes -R 127.0.0.1:${serverPort}:127.0.0.1:${localPort} user@loadpilot-server`,
  };
}

/** What an administrator needs in order to approve one address. */
export function approvalRequest(origin: string): string {
  const host = new URL(origin).hostname.replace(/^\[|\]$/g, '');
  const isIp = /^[\d.]+$/.test(host) || host.includes(':');
  return `Please approve this Kubernetes cluster in Loadpilot's server settings.
Add to CONNECTION_ALLOWED_ORIGINS: ${origin}
Add to CONNECTION_ALLOWED_ADDRESSES: ${isIp ? host : `every IP address that ${host} resolves to on the Loadpilot server`}
Keep the existing entries, separate them with commas, then restart Loadpilot.`;
}
