import { Suspense } from 'react';
import { ProjectsWorkspace } from '../../../features/projects/projects-workspace';

export const metadata = { title: 'Projects | Loadpilot' };

export default function ProjectsPage() {
  return (
    <Suspense fallback={<p role="status">Loading projects…</p>}>
      <ProjectsWorkspace />
    </Suspense>
  );
}
