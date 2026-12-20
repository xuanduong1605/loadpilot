'use client';
import dynamic from 'next/dynamic';
import { useSearchParams } from 'next/navigation';
import { ScriptLibrary } from './script-library';

const ScenarioEditor = dynamic(
  () => import('./scenario-editor').then(mod => mod.ScenarioEditor),
  { ssr: false },
);

export function ScriptWorkspace({ editor = false }: { editor?: boolean }) {
  const query = useSearchParams();
  if (!editor && !query.get('id')) return <ScriptLibrary />;
  return <ScenarioEditor />;
}
