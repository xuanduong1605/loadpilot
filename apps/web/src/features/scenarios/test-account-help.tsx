'use client';

import { useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { Notice } from '../../components/form-controls';
import { CopyBlock } from '../projects/access-help';
import type { ConnectionView } from '../targets/connection-types';
import { testAccountCommand } from './script-source';

/** The account is created with kubectl, so its password never reaches Loadpilot. */
export function TestAccountHelp({ targetId, targetName }: { targetId: string; targetName: string }) {
  const [namespace, setNamespace] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    setNamespace(undefined);
    void api<ConnectionView>(`/api/integrations/targets/${targetId}/connection`, { signal: controller.signal })
      .then(view => setNamespace(view?.worker?.namespace ?? undefined))
      .catch(() => { /* The command then shows a placeholder. */ });
    return () => controller.abort();
  }, [targetId]);

  return (
    <Notice title={`This script logs in to ${targetName} with a test account`} tone="info">
      <p>Create it once. Loadpilot never sees the password. Put two lines in a file named <code>account.env</code>, <code>username=…</code> and <code>password=…</code>, run this, then delete the file:</p>
      <CopyBlock label="command to create the test account" text={testAccountCommand(targetId, namespace ?? 'WORKER_NAMESPACE')} />
      {!namespace && <p>Replace <code>WORKER_NAMESPACE</code> with the namespace where the load workers run.</p>}
      <p>Use an account made for testing, never a real person&apos;s.</p>
    </Notice>
  );
}
