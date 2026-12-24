/** Kubernetes RBAC and kubectl text for the access Loadpilot needs. Every rule is additive and read-only, except self-renewal and the separate change account. */

export const DEFAULT_ACCOUNT = 'loadpilot-inspector';

export type AccessAccount = { namespace: string; name: string };

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DNS_NAME = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
const SERVICE_TARGET = /^(?:https?:)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?:[a-z0-9-]{1,63}$/;
const ORIGIN = /^https:\/\/(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::\d{1,5})?$/;

function checked(value: string, pattern: RegExp): string {
  if (!pattern.test(value)) throw new Error('Unexpected Kubernetes name.');
  return value;
}

/** Reads `system:serviceaccount:<namespace>:<name>`. */
export function parseAccount(accountName: string | null | undefined): AccessAccount | null {
  const parts = (accountName ?? '').split(':');
  if (parts.length !== 4 || parts[0] !== 'system' || parts[1] !== 'serviceaccount') return null;
  return DNS_LABEL.test(parts[2]) && DNS_NAME.test(parts[3]) ? { namespace: parts[2], name: parts[3] } : null;
}

/** The account named inside a ServiceAccount token. Display only: the server verifies the real identity. */
export function accountFromToken(token: string): AccessAccount | null {
  try {
    const body = token.split('.')[1].replaceAll('-', '+').replaceAll('_', '/');
    const claims = JSON.parse(atob(body)) as { sub?: unknown };
    return typeof claims.sub === 'string' ? parseAccount(claims.sub) : null;
  } catch {
    return null;
  }
}

function role(name: string, namespace: string, account: AccessAccount, rules: string[]): string {
  return `apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: ${name}
  namespace: ${namespace}
rules:
${rules.join('\n')}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: ${name}
  namespace: ${namespace}
subjects:
  - kind: ServiceAccount
    name: ${account.name}
    namespace: ${account.namespace}
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: ${name}
`;
}

function rule(group: string, resources: string[], verbs: string[], names: string[] = []): string {
  const list = (values: string[]) => `[${values.map(value => `"${value}"`).join(', ')}]`;
  return [
    `  - apiGroups: ["${group}"]`,
    `    resources: ${list(resources)}`,
    ...(names.length > 0 ? [`    resourceNames: ${list(names)}`] : []),
    `    verbs: ${list(verbs)}`,
  ].join('\n');
}

function safeAccount(account: AccessAccount): AccessAccount {
  return { namespace: checked(account.namespace, DNS_LABEL), name: checked(account.name, DNS_NAME) };
}

/** Lets an existing account list what Loadpilot reads in one namespace. */
export function readManifest(namespace: string, account: AccessAccount): string {
  return role('loadpilot-read', checked(namespace, DNS_LABEL), safeAccount(account), [
    rule('apps', ['deployments', 'replicasets'], ['get', 'list']),
    rule('', ['pods', 'services'], ['get', 'list']),
    rule('metrics.k8s.io', ['pods'], ['get', 'list']),
  ]);
}

/** Lets an account renew its own token, and no other account's. */
export function renewalManifest(account: AccessAccount): string {
  const safe = safeAccount(account);
  return role('loadpilot-renew', safe.namespace, safe, [rule('', ['serviceaccounts/token'], ['create'], [safe.name])]);
}

/** Lets an account read one Prometheus Service through the Kubernetes API. */
export function prometheusManifest(proxyUrl: string, account: AccessAccount): string | null {
  const match = /\/namespaces\/([^/]+)\/services\/([^/]+)\/proxy\/?$/.exec(proxyUrl);
  if (!match || !DNS_LABEL.test(match[1]) || !SERVICE_TARGET.test(match[2])) return null;
  const plain = match[2].replace(/^https?:/, '');
  return role(`loadpilot-prometheus-${plain.split(':')[0]}`, match[1], safeAccount(account), [
    rule('', ['services/proxy'], ['get'], [...new Set([match[2], plain])]),
  ]);
}

/** A new read-only account for one namespace, able to renew itself. */
export function setupManifest(namespace: string): string {
  const account = { namespace: checked(namespace, DNS_LABEL), name: DEFAULT_ACCOUNT };
  return `apiVersion: v1
kind: ServiceAccount
metadata:
  name: ${account.name}
  namespace: ${account.namespace}
---
${readManifest(namespace, account)}---
${renewalManifest(account)}`;
}

export const CHANGE_ACCOUNT = 'loadpilot-changer';

/** A separate account that can change one Deployment. Kubernetes cannot limit patch to single fields. */
export function changeManifest(namespace: string, deployment: string): string {
  const account = { namespace: checked(namespace, DNS_LABEL), name: CHANGE_ACCOUNT };
  return `apiVersion: v1
kind: ServiceAccount
metadata:
  name: ${account.name}
  namespace: ${account.namespace}
automountServiceAccountToken: false
---
${role('loadpilot-change', account.namespace, account, [
    rule('apps', ['deployments'], ['get', 'patch'], [checked(deployment, DNS_NAME)]),
    rule('autoscaling', ['horizontalpodautoscalers'], ['list']),
  ])}`;
}

/** Double quotes keep this identical in PowerShell, cmd, bash and zsh. The first line names the cluster kubectl uses. */
export const ADDRESS_COMMAND = `kubectl config view --minify -o jsonpath="{.current-context}{'\\n'}{.clusters[0].cluster.server}{'\\n'}"`;

export type Shell = 'posix' | 'powershell';

export const ACCESS_FILE = 'loadpilot-access.json';

/**
 * One paste that creates the account and writes the connection file. Only the public cluster certificate is read
 * from kubeconfig, never the user's own credentials.
 */
export function setupScript(namespace: string, origin: string, shell: Shell): string {
  const ns = checked(namespace, DNS_LABEL);
  checked(origin, ORIGIN);
  const yaml = setupManifest(ns).trimEnd();
  const token = `kubectl create token ${DEFAULT_ACCOUNT} -n ${ns} --duration=1h`;
  const ca = "kubectl config view --raw --minify --flatten -o jsonpath='{.clusters[0].cluster.certificate-authority-data}'";
  if (shell === 'powershell') {
    return `& {
$ErrorActionPreference = 'Stop'
@'
${yaml}
'@ | kubectl apply -f -
if ($LASTEXITCODE) { throw 'The account was not created.' }
$token = ${token}
if ($LASTEXITCODE) { throw 'The token was not created.' }
$ca = ${ca}
$file = Join-Path $HOME '${ACCESS_FILE}'
@{ format = 'loadpilot-access-v1'; namespace = '${ns}'; kubernetesUrl = '${origin}'; kubernetesToken = "$token"; kubernetesCaData = "$ca" } | ConvertTo-Json | Set-Content -Encoding ascii $file
"Created $file"
}`;
  }
  return `(
set -e
umask 077
kubectl apply -f - <<'EOF'
${yaml}
EOF
token=$(${token})
ca=$(${ca})
printf '{"format":"loadpilot-access-v1","namespace":"${ns}","kubernetesUrl":"${origin}","kubernetesToken":"%s","kubernetesCaData":"%s"}\\n' "$token" "$ca" > "$HOME/${ACCESS_FILE}"
echo "Created $HOME/${ACCESS_FILE}"
)`;
}
