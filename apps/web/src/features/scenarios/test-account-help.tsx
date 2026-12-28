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
    <Notice title={`Create a test account for ${targetName}`} tone="info">
      <p>Save the username and password of a test account in <code>account.env</code>, as <code>username=…</code> and <code>password=…</code>. Run this, then delete the file. Loadpilot never sees the password.</p>
      <CopyBlock label="command to create the test account" text={testAccountCommand(targetId, namespace ?? 'WORKER_NAMESPACE')} />
      {!namespace && <p>Replace <code>WORKER_NAMESPACE</code> with the namespace of your worker.</p>}
    </Notice>
  );
}
