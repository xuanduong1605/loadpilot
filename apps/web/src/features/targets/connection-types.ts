export type ConnectionView = { revision: number; kubernetesUrl: string; kubernetesCa: string; hasKubernetesToken: boolean;
  prometheusUrl: string; prometheusCa: string; hasPrometheusToken: boolean; updatedAt: string | null;
  inherited?: boolean;
  worker?: { revision: number; version: number; url: string; ca: string; namespace: string | null; legacy: boolean; inherited?: boolean } | null };
export type ConnectionPolicy = {
  secureTransport?: boolean;
  encryptionAvailable: boolean;
  allowedOrigins: string[];
  workerTokenAutoRenewal?: boolean;
  workerTokenRenewBeforeSeconds?: number;
  workerTokenDurationSeconds?: number;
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
export type Usage = { state: string; timestamp: string | null; window: string | null; cpuMillicores: number | null; memoryBytes: number | null };
export type Telemetry = {
  state: string;
  collectedAt: string;
  source: string;
  diskBytes: number | null;
  networkRxBytesPerSec: number | null;
  networkTxBytesPerSec: number | null;
};
export type Inspection = { targetId: string; targetRevision: number; connectionRevision: number; collectedAt: string;
  api: Check; kubernetes: Check; metrics: Check; prometheus: Check;
  workload: { uid: string; generation: number | null; observedGeneration: number | null; desiredReplicas: number | null;
    readyReplicas: number | null; availableReplicas: number | null; updatedReplicas: number | null } | null;
  pods: { name: string; phase: string | null; ready: boolean | null; restarts: number | null; cpuRequestMillicores: number | null;
    cpuLimitMillicores: number | null; memoryRequestBytes: number | null; memoryLimitBytes: number | null; usage: Usage }[];
  telemetry?: Telemetry | null };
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
