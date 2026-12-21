export type PrometheusAuthMode = 'INDEPENDENT' | 'SHARED_KUBERNETES';

export type InspectionRenewalStatus =
  | 'NOT_ENROLLED'
  | 'READY'
  | 'RENEWING'
  | 'RECONNECTING'
  | 'PERMISSION_DENIED'
  | 'ACTION_REQUIRED';

export type ConnectionView = {
  revision: number;
  kubernetesUrl: string;
  kubernetesCa: string;
  hasKubernetesToken: boolean;
  prometheusUrl: string;
  prometheusCa: string;
  hasPrometheusToken: boolean;
  updatedAt: string | null;
  inherited?: boolean;
  kubernetesTokenExpiresAt?: string | null;
  kubernetesTokenExpiringSoon?: boolean | null;
  prometheusTokenExpiresAt?: string | null;
  prometheusTokenExpiringSoon?: boolean | null;
  version?: number;
  prometheusVersion?: number;
  prometheusAuthMode?: PrometheusAuthMode;
  inspectionAccountName?: string | null;
  inspectionAccountUid?: string | null;
  inspectionAutoRenewable?: boolean;
  inspectionRenewalStatus?: InspectionRenewalStatus | string | null;
  inspectionRenewalMessage?: string | null;
  inspectionLastRenewedAt?: string | null;
  worker?: {
    revision: number;
    version: number;
    url: string;
    ca: string;
    namespace: string | null;
    accountName?: string | null;
    accountUid?: string | null;
    legacy: boolean;
    inherited?: boolean;
    tokenExpiresAt?: string | null;
    tokenExpiringSoon?: boolean | null;
  } | null;
};

export type ConnectionPolicy = {
  secureTransport?: boolean;
  encryptionAvailable: boolean;
  allowedOrigins: string[];
  workerTokenAutoRenewal?: boolean;
  workerTokenRenewBeforeSeconds?: number;
  workerTokenDurationSeconds?: number;
  inspectionTokenAutoRenewal?: boolean;
  inspectionTokenRenewBeforeSeconds?: number;
  inspectionTokenDurationSeconds?: number;
};

export type Check = { state: string; message: string; checkedAt: string; source: string; httpStatus: number | null };
export type WorkerCheck = { state: string; message: string; tokenExpiresAt?: string | null; expiringSoon?: boolean };
export type WorkerRenewalResult = {
  state: string;
  message: string;
  tokenExpiresAt?: string | null;
  revision?: number | null;
  version?: number | null;
  renewed: boolean;
  inherited: boolean;
};

export type InspectionRenewalResult = {
  state: string;
  renewalStatus: string;
  message: string;
  tokenExpiresAt?: string | null;
  revision?: number | null;
  version?: number | null;
  renewed: boolean;
  inherited: boolean;
  autoRenewable: boolean;
  accountName?: string | null;
  accountUid?: string | null;
};

export type Usage = { state: string; timestamp: string | null; window: string | null; cpuMillicores: number | null; memoryBytes: number | null };
export type Telemetry = {
  state: string;
  collectedAt: string;
  source: string;
  diskBytes: number | null;
  networkRxBytesPerSec: number | null;
  networkTxBytesPerSec: number | null;
  diskState?: string | null;
  networkState?: string | null;
  detail?: string | null;
};

export type Inspection = {
  targetId: string;
  targetRevision: number;
  connectionRevision: number;
  collectedAt: string;
  api: Check;
  kubernetes: Check;
  metrics: Check;
  prometheus: Check;
  workload: {
    uid: string;
    generation: number | null;
    observedGeneration: number | null;
    desiredReplicas: number | null;
    readyReplicas: number | null;
    availableReplicas: number | null;
    updatedReplicas: number | null;
  } | null;
  pods: {
    name: string;
    phase: string | null;
    ready: boolean | null;
    restarts: number | null;
    cpuRequestMillicores: number | null;
    cpuLimitMillicores: number | null;
    memoryRequestBytes: number | null;
    memoryLimitBytes: number | null;
    usage: Usage;
  }[];
  telemetry?: Telemetry | null;
};

export type PreviewInspection = {
  collectedAt: string;
  api: Check;
  kubernetes: Check;
  metrics: Check;
  prometheus: Check;
  worker: WorkerCheck;
  workload: Inspection['workload'];
  pods: Inspection['pods'];
};

export type DiscoveredService = {
  serviceName: string;
  namespace: string;
  port: number;
  portName: string;
  scheme: string;
  url: string;
  type: string;
  selector: Record<string, string>;
  serviceUid?: string | null;
};

export type DiscoveredDeployment = {
  name: string;
  containers: string[];
  labels: Record<string, string>;
};

export type DiscoveredMonitoring = {
  serviceName: string;
  namespace: string;
  port: number;
  scheme: string;
  proxyUrl: string;
  authMode: PrometheusAuthMode;
  status: string;
  message: string;
};

export type DiscoveryResult = {
  collectedAt: string;
  namespace: string;
  status: Check;
  services: DiscoveredService[];
  deployments: DiscoveredDeployment[];
  podMetrics?: Check | null;
  monitoring?: DiscoveredMonitoring[];
};

export type MetricCategory = 'APPLICATION' | 'CONTAINER' | 'POD' | 'CLUSTER';

export type MetricSourceStatus = {
  id: string;
  name: string;
  status: string;
  reason: string;
  lastSampleAt?: string | null;
  enableGuidance?: string | null;
  reasonCode?: string | null;
};

export type ServiceBindingCandidate = {
  serviceName: string;
  serviceUid: string;
  selector: Record<string, string>;
};

export type ServiceBindingInfo = {
  status: string;
  reasonCode: string;
  serviceName?: string | null;
  serviceUid?: string | null;
  persisted: boolean;
  message: string;
  candidates: ServiceBindingCandidate[];
};

export type MetricCapabilityStatus = {
  id: string;
  name: string;
  status: string;
  reasonCode: string;
  reason: string;
  scope?: string | null;
  lastSampleAt?: string | null;
  enableGuidance?: string | null;
};

export type CatalogMetric = {
  id: string;
  name: string;
  displayName: string;
  category: MetricCategory;
  source: string;
  sourceLabel: string;
  metricType: string;
  unit: string;
  scope: string;
  scopeDetail: string;
  latestValue: number | null;
  lastSampleAt?: string | null;
  status: string;
  statusReason?: string | null;
  enableGuidance?: string | null;
  queryableHistory: boolean;
  reasonCode?: string | null;
  serviceBinding?: string | null;
};

export type MetricCatalog = {
  targetId: string;
  namespace: string;
  deployment: string;
  container: string;
  selectedPod?: string | null;
  collectedAt: string;
  connectionRevision: number;
  credentialVersion: number;
  pods: string[];
  sources: MetricSourceStatus[];
  metrics: CatalogMetric[];
  truncated: boolean;
  warnings: string[];
  serviceBinding?: ServiceBindingInfo | null;
  capabilities?: MetricCapabilityStatus[];
};

export type MetricSeriesPoint = {
  timestamp: string;
  value: number | null;
};

export type MetricSeriesResponse = {
  targetId: string;
  metricId: string;
  metricName: string;
  displayName: string;
  unit: string;
  source: string;
  sourceLabel: string;
  scope: string;
  scopeDetail: string;
  range: string;
  stepSeconds: number;
  start: string;
  end: string;
  collectedAt: string;
  status: string;
  statusReason?: string | null;
  truncated: boolean;
  warnings: string[];
  points: MetricSeriesPoint[];
  reasonCode?: string | null;
  serviceBinding?: string | null;
};
