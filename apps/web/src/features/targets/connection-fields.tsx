import type { Dispatch, SetStateAction } from 'react';
import { BrandLogo } from '../../components/brand-logo';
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
      <div className={styles.wide}><TextField id="connection-kube-url" label="Kubernetes URL" type="url" required maxLength={2048} placeholder="https://cluster.example.com:6443" {...field('kubernetesUrl')} /></div>
      <div className={styles.wide}><TextField id="connection-kube-token" label="Cluster token" type="password" autoComplete="off" required={!hasToken} maxLength={8192}
        hint={hasToken ? 'Leave blank to keep the saved token.' : undefined} {...field('kubernetesToken')} /></div>
      <details className={`${styles.wide} ${styles.optional}`} open={values.kubernetesCa ? true : undefined}>
        <summary>Private certificate</summary>
        <label htmlFor="connection-kube-ca">Kubernetes CA certificate (PEM)</label><textarea id="connection-kube-ca" rows={4} maxLength={16384} {...field('kubernetesCa')} />
      </details>
    </fieldset>
    <details className={styles.optional} open={values.prometheusUrl ? true : undefined}>
      <summary><BrandLogo brand="prometheus" size={16} /> Prometheus</summary>
      <fieldset className={styles.fields} disabled={disabled}>
        {onPrometheusAuthModeChange && (
          <div className={styles.wide}>
            <label htmlFor="connection-prom-auth-mode">Sign in with</label>
            <select
              id="connection-prom-auth-mode"
              value={prometheusAuthMode ?? 'INDEPENDENT'}
              onChange={event => onPrometheusAuthModeChange(event.target.value === 'SHARED_KUBERNETES' ? 'SHARED_KUBERNETES' : 'INDEPENDENT')}
            >
              <option value="INDEPENDENT">Its own token</option>
              <option value="SHARED_KUBERNETES">The cluster token</option>
            </select>
          </div>
        )}
        <div className={styles.wide}><TextField id="connection-prom-url" label="Prometheus URL" type="url" maxLength={2048} placeholder={sharedProm ? 'https://cluster.example.com:6443/api/v1/namespaces/monitoring/services/prometheus:9090/proxy' : 'https://prometheus.example.com'} {...field('prometheusUrl')} /></div>
        {!sharedProm && (
          <div className={styles.wide}><TextField id="connection-prom-token" label="Prometheus token" type="password" autoComplete="off" maxLength={8192}
            hint={hasPrometheusToken ? 'Leave blank to keep the saved token.' : undefined} {...field('prometheusToken')} /></div>
        )}
        {!sharedProm && (
          <div className={styles.wide}><label htmlFor="connection-prom-ca">Prometheus CA certificate (PEM)</label><textarea id="connection-prom-ca" rows={4} maxLength={16384} {...field('prometheusCa')} /></div>
        )}
      </fieldset>
    </details>
  </>;
}
