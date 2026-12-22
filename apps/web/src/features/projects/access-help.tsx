'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, TextField } from '../../components/form-controls';
import { Icon } from '../../components/icon';
import { isDnsLabel, validateEndpointUrl } from '../targets/registration-validation';
import { ACCESS_FILE, ADDRESS_COMMAND, setupScript, type Shell } from './access-manifest';
import { approvalRequest, clusterAddress, type ClusterAddress } from './cluster-address';
import styles from './access-help.module.css';

/** A command or value the user takes elsewhere. */
export function CopyBlock({ label, text }: { label: string; text: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [scrolls, setScrolls] = useState(false);
  const textRef = useRef<HTMLPreElement>(null);
  // Only text that scrolls needs a Tab stop of its own.
  useEffect(() => {
    const element = textRef.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setScrolls(element.scrollHeight > element.clientHeight + 1));
    observer.observe(element);
    return () => observer.disconnect();
  }, [text]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState('copied');
    } catch {
      setState('failed');
    }
  }
  return (
    <div className={styles.copyBlock}>
      <pre ref={textRef} role="group" tabIndex={scrolls ? 0 : undefined} aria-label={label}>{text}</pre>
      <Button variant="secondary" aria-label={`Copy ${label}`} onClick={() => void copy()}>
        {state === 'copied' ? 'Copied' : 'Copy'}
      </Button>
      <span className={styles.srOnly} role="status">{state === 'copied' ? `${label} copied` : ''}</span>
      {state === 'failed' && <small role="alert">Copying is blocked by the browser. Select the text instead.</small>}
    </div>
  );
}

/** Save the rules as a file, then apply it. Works the same in every shell, and the file can be sent to someone else. */
export function ManifestStep({ filename, yaml }: { filename: string; yaml: string }) {
  function download() {
    const url = URL.createObjectURL(new Blob([yaml], { type: 'application/yaml' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
  }
  return (
    <div className={styles.manifest}>
      <div>
        <Button variant="secondary" onClick={download}>
          <Icon name="download" width={14} height={14} />Download {filename}
        </Button>
      </div>
      <p>Then run this in the folder where you saved it:</p>
      <CopyBlock label={`command to apply ${filename}`} text={`kubectl apply -f ${filename}`} />
      <details>
        <summary>Review the file</summary>
        <CopyBlock label={filename} text={yaml} />
      </details>
    </div>
  );
}

/** Text the user can send to whoever runs the Loadpilot server. */
export function ApprovalRequest({ origin }: { origin: string }) {
  return (
    <div className={styles.manifest}>
      <p>Loadpilot only connects to approved addresses, and <code>{origin}</code> is not one yet. Send this to your Loadpilot administrator:</p>
      <CopyBlock label="approval request" text={approvalRequest(origin)} />
    </div>
  );
}

export function TunnelStep({ command }: { command: string }) {
  return (
    <div className={styles.manifest}>
      <p>
        This cluster runs on your computer, so the Loadpilot server needs a tunnel to it. Replace <code>user@loadpilot-server</code> with
        your SSH login for that server, run this in a second terminal, and keep it open while you use Loadpilot.
      </p>
      <CopyBlock label="tunnel command" text={command} />
    </div>
  );
}

const TYPING_PAUSE = 600;

/** The value once typing pauses, so a half-typed one is neither judged nor announced. */
function useSettled(value: string): [string, () => void] {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), TYPING_PAUSE);
    return () => clearTimeout(timer);
  }, [value]);
  return [settled, () => setSettled(value)];
}

function addressVerdict(cluster: ClusterAddress): string {
  if (cluster.kind === 'invalid') return cluster.error;
  if (cluster.kind !== 'ready') return '';
  const tunnel = cluster.tunnel ? 'This cluster needs a tunnel. ' : '';
  if (cluster.approved === null) return tunnel;
  return tunnel + (cluster.approved ? 'Address approved.' : 'Address not approved yet. A request for your administrator is below.');
}

function thisShell(): Shell {
  return typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent) ? 'powershell' : 'posix';
}

/** Checks the address first, then gives one command that produces the connection file. */
export function GetAccessGuide({ namespace, namespaceField, address, allowedOrigins, disabled, onAddress, onChooseFile }: {
  namespace: string;
  /** The form's own namespace field, shown here while the guide is open. */
  namespaceField: ReactNode;
  address: string;
  allowedOrigins?: string[];
  disabled: boolean;
  onAddress: (value: string) => void;
  onChooseFile: () => void;
}) {
  const [shell, setShell] = useState<Shell>(thisShell);
  const [checkedAddress, checkNow] = useSettled(address);
  const ns = namespace.trim().toLowerCase();
  const cluster = clusterAddress(validateEndpointUrl(checkedAddress, { requireTls: true, rootPathOnly: true }), allowedOrigins);
  const ready = cluster.kind === 'ready' && isDnsLabel(ns);
  return (
    <div className={styles.guide}>
      <p>
        You need <code>kubectl</code> 1.24 or newer, a cluster on Kubernetes 1.28 or newer, and permission to create Roles in your
        app&apos;s namespace. If someone else manages the cluster, ask them to follow these steps and send you the file securely.
      </p>
      <ol>
        <li>
          <h3>Check the cluster address</h3>
          <p>Run this. It prints the cluster <code>kubectl</code> is using, then its address. Make sure it is the right cluster.</p>
          <CopyBlock label="address command" text={ADDRESS_COMMAND} />
          <TextField
            id="wizard-guide-address"
            label="Cluster address"
            type="url"
            disabled={disabled}
            value={address}
            placeholder="https://cluster.example.com:6443"
            error={cluster.kind === 'invalid' ? cluster.error : undefined}
            onChange={event => onAddress(event.target.value)}
            onBlur={checkNow}
          />
          <span className={styles.srOnly} role="status">{addressVerdict(cluster)}</span>
          <div className={styles.addressResult}>
            {cluster.kind === 'ready' && (
              <>
                {cluster.tunnel && <TunnelStep command={cluster.tunnel} />}
                {cluster.approved && (
                  <p className={styles.approved}><Icon name="check" width={14} height={14} />Loadpilot is allowed to connect to {cluster.origin}.</p>
                )}
                {cluster.approved === false && <ApprovalRequest origin={cluster.origin} />}
              </>
            )}
          </div>
        </li>
        <li>
          <h3>Create the connection file</h3>
          {namespaceField}
          {ready ? (
            <>
              <div className={styles.shells} role="group" aria-label="Terminal">
                {([['posix', 'macOS or Linux'], ['powershell', 'Windows PowerShell']] as const).map(([value, label]) => (
                  <button key={value} type="button" aria-pressed={shell === value} onClick={() => setShell(value)}>{label}</button>
                ))}
              </div>
              {cluster.approved === false && <p>Wait until the address is approved: the file works for 1 hour.</p>}
              <p>Paste this into your terminal. It creates a read-only account in <code>{ns}</code> and saves <code>{ACCESS_FILE}</code> in your home folder.</p>
              <CopyBlock label="setup command" text={setupScript(ns, cluster.origin, shell)} />
            </>
          ) : <p>Enter the cluster address and namespace to get your command.</p>}
        </li>
        <li>
          <h3>Choose the file</h3>
          <p>Its token lasts 1 hour, and Loadpilot renews access after you connect. Delete the file once you are connected.</p>
          <div>
            <Button variant="secondary" disabled={disabled} onClick={onChooseFile}>
              <Icon name="upload" width={14} height={14} />Choose {ACCESS_FILE}
            </Button>
          </div>
        </li>
      </ol>
    </div>
  );
}
