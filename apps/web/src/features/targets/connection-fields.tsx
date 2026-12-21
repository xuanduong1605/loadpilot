import type { Dispatch, SetStateAction } from 'react';
import { TextField } from '../../components/form-controls';
import type { ConnectionValues } from './connection-file';
import type { PrometheusAuthMode } from './connection-types';
import styles from './targets.module.css';

export function ConnectionFields({
  values,
  setValues,
  disabled,
  hasToken = false,
  hasPrometheusToken = false,
  prometheusAuthMode,
  onPrometheusAuthModeChange,
}: {
  values: ConnectionValues;
  setValues: Dispatch<SetStateAction<ConnectionValues>>;
  disabled: boolean;
  hasToken?: boolean;
  hasPrometheusToken?: boolean;
  prometheusAuthMode?: PrometheusAuthMode;
  onPrometheusAuthModeChange?: (mode: PrometheusAuthMode) => void;
}) {
  const field = (name: keyof ConnectionValues) => ({ value: values[name], onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setValues(previous => ({ ...previous, [name]: event.target.value })) });
  const sharedProm = prometheusAuthMode === 'SHARED_KUBERNETES';
  return <>
    <fieldset className={styles.fields} disabled={disabled}><legend>Kubernetes connection</legend>
      <div className={styles.wide}><TextField id="connection-kube-url" label="Kubernetes API URL" type="url" required maxLength={2048} placeholder="https://cluster.example.com:6443" {...field('kubernetesUrl')} /></div>
      <div className={styles.wide}><TextField id="connection-kube-token" label="Read-only Kubernetes token" type="password" autoComplete="off" required={!hasToken} maxLength={8192}
        hint={hasToken ? 'Leave blank to keep the saved token.' : undefined} {...field('kubernetesToken')} /></div>
      <details className={`${styles.wide} ${styles.optional}`} open={values.kubernetesCa ? true : undefined}>
        <summary>Certificate authority (optional)</summary>
        <label htmlFor="connection-kube-ca">Kubernetes CA certificate (PEM)</label><textarea id="connection-kube-ca" rows={4} maxLength={16384} {...field('kubernetesCa')} />
        <p className={styles.hint}>Private CA only.</p>
      </details>
    </fieldset>
    <details className={styles.optional} open={values.prometheusUrl ? true : undefined}>
      <summary>Monitoring (optional)</summary>
      <fieldset className={styles.fields} disabled={disabled}><legend>Prometheus</legend>
        {onPrometheusAuthModeChange && (
          <div className={styles.wide}>
            <label htmlFor="connection-prom-auth-mode">Prometheus authentication mode</label>
            <select
              id="connection-prom-auth-mode"
              value={prometheusAuthMode ?? 'INDEPENDENT'}
              onChange={event => onPrometheusAuthModeChange(event.target.value === 'SHARED_KUBERNETES' ? 'SHARED_KUBERNETES' : 'INDEPENDENT')}
            >
              <option value="INDEPENDENT">Independent endpoint &amp; token</option>
              <option value="SHARED_KUBERNETES">Shared Kubernetes Service proxy (renews with cluster token)</option>
            </select>
          </div>
        )}
        <div className={styles.wide}><TextField id="connection-prom-url" label="Prometheus URL" type="url" maxLength={2048} placeholder={sharedProm ? 'https://cluster.example.com:6443/api/v1/namespaces/monitoring/services/prometheus:9090/proxy' : 'https://prometheus.example.com'} {...field('prometheusUrl')} /></div>
        {!sharedProm && (
          <div className={styles.wide}><TextField id="connection-prom-token" label="Prometheus token (optional)" type="password" autoComplete="off" maxLength={8192}
            hint={hasPrometheusToken ? 'Leave blank to keep the saved token.' : undefined} {...field('prometheusToken')} /></div>
        )}
        {!sharedProm && (
          <div className={styles.wide}><label htmlFor="connection-prom-ca">Prometheus CA certificate (PEM, optional)</label><textarea id="connection-prom-ca" rows={4} maxLength={16384} {...field('prometheusCa')} /></div>
        )}
      </fieldset>
    </details>
  </>;
}
